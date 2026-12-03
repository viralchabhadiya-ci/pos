# POS

Offline-first point of sale for UAE retail. A till keeps selling with no internet,
VAT is calculated the same way on the till and the server, and every order syncs
exactly once when the connection returns.

Product spec: [POS Product PRD](https://claude.ai/artifact/FEeGFjWrHQxDk3v1dJCWTf) ·
Research: [Odoo POS Blueprint](https://claude.ai/artifact/1kkW4wY7pSKbTTkpX2akY4)

## What is in this repo

| Path | What it is |
| --- | --- |
| `packages/core` | Shared money, pricing and VAT engine, payment checks, receipt numbers, wire schemas. Runs on the till and the server. |
| `apps/api` | Backend API: Fastify + PostgreSQL. Device pairing, catalog sync, shifts and cash control, idempotent order sync, refunds, stock ledger, daily report, audit log. |
| `apps/till` | Till app: React + Vite PWA with a local IndexedDB database and an outbox. Pair, PIN login, open shift, sell, split payment, bilingual tax invoice, refund, cash in/out, close shift. |
| `apps/hub` | Store hub: a small Node service on one PC in the shop. Tills connect to it; it forwards to the cloud, queues everything while the internet is down, lets tills find each other's sales offline, and drives the LAN receipt printer and cash drawer. |
| `apps/backoffice` | Back office web app for owners and managers: sales dashboard, products and prices, categories, stock, staff and PINs, registers and device pairing, bill search and detail. Works on desktop and phone. |
| `apps/owner` | Owner app: a phone-first PWA for owners and managers. Live sales, alerts, approving till requests, and the daily summary email. Installs to the home screen. |
| `apps/staff` | Staff app: a phone PWA for the shop floor. Price check, stock counts, checking in deliveries and asking for shelf labels, with the phone camera as the scanner. |
| `apps/shop` | Online shop for customers: a phone-first web page per business (`#/<shop>`). Browse, basket, click-and-collect order, order status page with the pickup code. English and Arabic. |
| `packages/escpos` | Printer-neutral receipt document and its ESC/POS encoding (text, rows, barcode, QR, cut, drawer kick) for 80 mm and 58 mm thermal printers. |

## Run it locally

Requirements: Node 22, pnpm 10, PostgreSQL 16 (or `docker compose up -d db`).

```bash
pnpm install
cp apps/api/.env.example apps/api/.env   # adjust DATABASE_URL if needed
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/pos_dev

pnpm --filter @pos/api seed    # demo Dubai minimart; prints a pairing code
pnpm dev:api                   # http://localhost:3000
pnpm dev:till                  # http://localhost:5173
pnpm dev:backoffice            # http://localhost:5174
pnpm dev:owner                 # http://localhost:5175
pnpm dev:staff                 # http://localhost:5176
pnpm dev:shop                  # http://localhost:5177/#/<shop address>
```

Open the till, enter the pairing code, sign in with PIN `1234` (cashier) and open a shift.
The manager PIN `9999` approves price changes, discounts above 10%, voids, refunds and opening the drawer with no sale. A manager or owner signed in to the till is not asked.
A new pairing code: `pnpm --filter @pos/api pair <registerId>`, or **Tills & devices → Pair a device** in the back office.

### On the till

- **Park a sale:** Park puts the cart aside so you can serve the next customer. Parked (with a count)
  brings it back. Parked sales stay on that till, even after a restart.
- **Line note:** select a line and tap Note (for example "no sugar"). It prints under the item and
  shows on the digital receipt.
- **X and Z reports:** Menu → Print X report prints the shift so far without closing it. Closing the
  shift prints the Z report with the cash count and difference. Both need the hub printer.
- **Digital receipt:** set `PUBLIC_URL` on the API to its public address. Every printed receipt then
  carries a QR code that opens `/r/<order id>`, a bilingual tax invoice page the customer can keep.
  The id is a random UUID, so only someone holding the receipt can open it.
- **No manager in the shop:** every manager PIN screen has *Ask the owner on their phone*. The
  request appears in the owner app (Approvals) with the amount; the till carries on by itself once
  the owner approves, or shows the denial and the owner's note. Leaving the screen withdraws the
  request. This needs the internet; the PIN works offline.
- **Audit:** voids, drawer opens with no sale, price changes, big discounts and refunds are written to
  the audit log with who approved them (Back office → Audit log → Till: voids, drawer, overrides).
  They are queued like sales, so they arrive after an outage too.
- **Send the receipt:** after a sale, *Send the receipt* opens WhatsApp with the receipt link (the
  customer's number is filled in when they are on the sale) or emails the link (`SMTP_URL` on the
  API; at most 3 emails per bill). Both need `PUBLIC_URL`.
- **Arabic:** the العربية / English button in the top bar switches the till between English and
  Arabic, right to left. Each till remembers its own choice. Keypads keep their usual order.
- **Customer display:** the screen the customer sees, with items in English and Arabic, totals, change
  and the receipt QR after payment. Two ways:
  - a second monitor on the same PC: Menu → Customer screen on this PC, then drag the window across;
  - a separate tablet: in the back office get a pairing code for the register with the role
    *display* and pair the tablet with it. It follows that register through the hub or the cloud.

### Back office

Sign in at http://localhost:5174 with `owner@demo.ae` / `demo1234`. Owners and managers sign in with
email and password; cashiers only use their PIN on the till. In development Vite forwards `/admin` to the
API on port 3000 (set `API_URL` to change it); a production build calls `VITE_API_URL`.

- **Dashboard:** the day's sales, bills, average bill, VAT, refunds, sales by hour, cash vs card,
  top products, the last 7 days and the latest bills. Days follow the store's timezone.
- **Products and categories:** price, barcode, Arabic name, VAT, per piece or per kg, hide from tills.
  Changes reach the tills on their next catalog sync, about a minute. Stock: goods received and corrections.
- **Staff:** add cashiers and managers, reset PINs, switch people off. PINs must be different for every
  active person, because the till knows who you are from the PIN alone. Managers can only manage cashiers.
- **Tills & devices:** add registers, get a 6-digit pairing code (15 minutes, works once), remove a lost
  device so its token stops working.
- **Sales:** search bills by number and date, open a bill to see items, VAT, payments and linked refunds.
- **Reports:** sales by product, category, cashier, payment method or day for any date range, and a
  VAT return view split like the FTA VAT 201 form (standard rated, zero rated, exempt), net of credit
  notes. Every report downloads as CSV.
  - *Margins* (by product or category): net sales, cost, gross profit and margin. Each sold line keeps the
    product's cost at the moment of sale, so later cost changes do not rewrite past margins. Products with
    no cost show a dash and stay out of the margin.
  - *Cashier performance:* bills, average bill, items per bill, discount rate, refunds, voids, drawer opens
    with no sale, shift hours and sales per hour.
  - *Scheduled:* the owner can email any report daily (yesterday), every Monday (the week before) or on the
    1st (last month), at a chosen hour, with the CSV attached. Failed sends are retried; *Send now* sends the
    last finished period straight away. Needs `SMTP_URL` for real emails.
- **Inventory:** stock in each store with its value at average cost, and every movement behind it.
  - *Suppliers:* contacts, TRN, payment terms and delivery time; each product can have several suppliers with
    their own code and last cost.
  - *Purchase orders:* draft, mark ordered, receive in one or more deliveries (with the supplier's invoice
    number), close short or cancel. Receiving books stock in, updates the moving average cost and remembers
    the supplier's price. Goods that come without an order can be received directly. Orders print.
  - *Reorder:* products at or below their reorder level (or, without one, below what the last 28 days of
    sales need over the supplier's delivery time), minus what is already ordered or in transit. Tick and
    turn them into one draft order per supplier.
  - *Transfers:* stock leaves the sending store when sent, shows as on its way, and comes in when the other
    store receives it. Anything that does not arrive is recorded as a difference.
  - *Stock counts:* the whole store or one category. Each figure is saved as it is typed and stamped with the
    time, so sales made while counting are not counted twice. Completing writes the corrections.
  - *Expiry:* products can track expiry dates, asked for when goods arrive. The Expiry tab lists batches
    expiring soon that are probably still on the shelf (oldest delivery assumed sold first) and writes them off.
  - *Corrections and write-offs* (expired, damaged, stolen) for several products at once, with a reason.
- **Products import and export:** a CSV with `name` and `price` plus optional `name_ar`, `category`,
  `barcode`, `extra_barcodes` (separated by `|`), `sku`, `cost`, `vat`, `unit`, `reorder_level`,
  `active`. The file is checked first; nothing is saved if any row has a problem. Rows match existing
  products by barcode, then SKU.
- **More barcodes per product** (old and new packs) and a **low stock alert level**; low items show
  on the dashboard and under Products → Low stock.
- **VAT rates:** standard, zero rated and exempt. Zero rated and exempt both charge 0% but are
  reported separately.
- **Customers:** search, add, edit, TRN for business customers, and their bills.
- **Audit log:** who changed what, from the back office and the tills.
- **Settings (owner):** store name, Arabic name, address, phone, TRN, cash rounding and receipt
  footer (`|` starts a new line). Tills pick the changes up with their next catalog sync.

Every change is written to the audit log with who made it.

### Staff app

A phone app for the shop floor (`apps/staff`, http://localhost:5176). Pair the phone once: back office →
**Tills & devices → Pair a device**, pick *Staff phone* and type the code. Staff then sign in with their till PIN
(five wrong PINs and the phone waits 5 minutes; closing the app signs them out). It needs the shop's Wi-Fi or data.

- **Scanning:** the camera button reads barcodes and QR codes, with the phone's own reader where there is one
  (Android Chrome) and a bundled ZXing reader elsewhere (iPhone). Typing a barcode, SKU or name always works.
- **Price check:** price, VAT, stock in this store and the others, last delivery. Scale barcodes show the weight
  and price on that label.
- **Count:** open stock counts for the store. Each scan opens the number to type, or adds 1 per scan. The
  expected figure is not shown. A manager completes the count in the back office.
- **Deliveries:** orders marked as ordered for the store. Tick off what arrived (with expiry dates where the
  product tracks them) and a manager books it in, which updates stock and the average cost.
- **Labels:** *Ask for labels* on a price check. The back office shows the requests in Scales & labels, adds
  them to the print list and marks them printed.

A staff phone's token only works for `/staff` routes, never the till's.

### Promotions, coupons and price lists

Promotions are set up in the back office (Promotions) and applied by the till by itself, offline too.

- **Kinds:** percent off items, buy X get Y (the cheapest units are the discounted ones; 100% makes them
  free), multi-buy (3 for AED 10), and percent or amount off the bill from a minimum spend.
- **Targets and timing:** all products, categories or chosen products; start and end dates, days of the
  week, happy-hour times in the store's timezone (an end before the start runs past midnight), and stores.
- **Rules at the till:** each item gets at most one item promotion, the lowest priority number first,
  then the single best bill promotion. Lines with a hand discount or price change, and returns, take no
  promotion; a hand discount on the whole bill turns bill promotions off. Discounts never stack by accident.
- **Coupons:** a promotion with a code applies only when the cashier enters it (Coupon, above the cart).
  The till checks codes against what it has synced. A use limit stops a coupon once reached; a till that
  was offline can still ring a few more up before it syncs, and those sales stand.
- **Customer on the sale:** Customer, above the cart, finds a customer by name or the last digits of their
  phone, or adds one.
- **Price lists:** other prices for some products (Price lists). Give a list to a customer (Customers) or
  a store (Settings). On the till a customer's list wins over the store's; other products keep their price.
  A line whose price was changed by hand keeps it.
- **Refunds** carry each item's share of the promotions it was sold with, so a customer gets back what they
  paid. The server checks this and writes a short refund to the audit log. The bill's own hand discount
  applies to the refund too.
- **Figures:** each promotion shows its uses and the discount given; bills and receipts list the
  promotions used. Hand discounts stay in the audit log as before; promotions do not.

### Loyalty, gift cards and store credit

Back office, **Loyalty & gift cards** (`#/loyalty`), and on the till the **Gift card** button and the
Gift card and Points payment methods.

- **Points:** earned on sales with a customer on them, at the rate the owner sets (points for each AED 1,
  points that pay AED 1, fewest points spent at once). The server works points out when the sale syncs,
  on what was bought less what points paid for; gift cards bought earn none. A refund takes back earned
  points in proportion to the goods returned, and gives back points that were spent.
- **Points are a payment, not a discount,** so VAT stays on the full price. The till checks the customer's
  balance online before spending; the points come off when the sale syncs, and an overdraw is written to
  the audit log rather than refused (the customer has already left).
- **Gift cards:** sold at the till as a line with no VAT (a voucher is not a supply until it is spent),
  offline too: the card is made or topped up when the sale syncs. Spending one needs the internet: the till
  holds the amount on the server first, and lets go of it if the payment is removed. Back office can issue
  cards, switch them off, change a balance with a note, and give back a hold that never became a sale
  (after 15 minutes).
- **Store credit** is a refund paid onto a gift card (a new number or the customer's own card).
- **Books:** gift cards sold are credited to the gift card liability account, spending debits it, and
  points spent go to the loyalty account. Gift card lines are left off the VAT return and e-invoices.
- The demo data has a customer (Fatima Al Mansoori, 0501234567, 2,500 points) and a card `GIFT-DEMO-100`
  with AED 100 on it. Migration `070_loyalty.sql`.

### Customers and marketing

Back office, **Customers** (birthday, tags and consent per channel on each customer) and **Marketing**
(`#/marketing`, head office only). On the till, a new customer with a mobile number has a tick box for
"agrees to get offers by SMS and WhatsApp".

- **Consent first.** Nothing goes to a customer who has not said yes on that channel (email, SMS,
  WhatsApp). The record keeps when and where consent last changed: till, back office (or the API) or the
  customer's own unsubscribe link. Consent is checked again just before each message is sent.
- **Segments** pick customers by rules, all of which must hold: spent at least / at most, number of bills,
  over the last N days, came in within N days, not back for N days, never bought, points, tags, birthday
  this month. The count for each channel updates as the rules change, and is worked out again when a
  campaign goes out.
- **Campaigns** go once to a segment (now or at a time), or every day as a **birthday offer** from 10:00 on
  the customer's birthday, once a year (29 February birthdays get theirs on the 28th). Messages fill in
  `{name}` (first name), `{points}`, `{coupon}` (a code from Promotions) and `{shop}`. Sending happens
  only between 09:00 and 21:00 in the shop's time. A failed send is tried 3 times. The campaign page shows
  sent, failed and skipped messages, and how many customers bought within 7 days and what they spent.
- **Unsubscribe:** every message carries a link (`/u/<token>`, in the text for SMS and WhatsApp, in the
  footer and the `List-Unsubscribe` header for email). The page asks first, in English and Arabic, so mail
  scanners cannot unsubscribe people by opening the link. Campaigns will not start until `PUBLIC_URL` is set.
- **Providers:** email uses the same mail server as reports (`SMTP_URL`). SMS uses Twilio
  (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `SMS_FROM`: a sender ID registered for the UAE). WhatsApp
  uses Meta's Cloud API (`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and `WHATSAPP_TEMPLATE`, an approved
  marketing template whose body is one `{{1}}`; `WHATSAPP_TEMPLATE_LANG` defaults to `en`). Without them,
  messages are written to the server log and the Marketing page says so. Run one API process: the worker
  that sends campaigns runs inside it. Migration `122_crm.sql`.

### Online store and click-and-collect

Customers order on the shop page (`apps/shop`, http://localhost:5177/#/demo-minimart) and **pay when they
collect**. Set it up in back office → Online store: **Settings** (owner) picks the shop address, the pickup
stores, a ready time, a minimum order, a note and whether to sell only what is in stock; **Products** chooses
what is on the shop and adds a description. Prices are each store's own (its price list), with VAT included,
and are checked again on the server when the order is placed.

Orders show in back office → Online store → **Orders** and on the till under **Online orders**. Mark one
**Packed and ready** and the customer gets an SMS (or email, if they gave one). When they arrive, the cashier
taps **Ring up**: the order goes into the cart as a normal sale, so payment, VAT, stock, receipts and
e-invoices all work as usual, and the online order is marked collected. Customers can cancel until the shop
accepts the order. Limits: 3 open orders per phone number and 10 orders per hour from one address.

Set `SHOP_URL` on the server to where `apps/shop` is served (for links in messages and the back office).
Build the shop with `VITE_API_URL` pointing to the API, or serve it so `/shop-api` reaches the API. Online card
payment and Shopify/WooCommerce sync are not in this step. Migration `123_online_store.sql`.

### TV screens (signage)

Show pictures, price boards, offers and messages on TVs in the stores: back office → **Screens**. Any TV, TV
stick or small PC with a web browser works. On the TV, open `<PUBLIC_URL>/tv` (http://localhost:3000/tv in
development). It shows a 6-digit code; enter it under **Connect a TV**. The TV remembers its screen, asks for
changes every minute and keeps playing what it has when the internet drops.

- **Playlists** (head office): slides in order. A slide is a picture, a price board (a category's products at
  that store's prices, VAT included, paging through long lists), an offer (one of your promotions; shown only
  while it runs at that store), a message, or a video from an https:// address. Each slide can be limited to
  dates, days and hours in the store's time, including past midnight.
- **Pictures** (head office): PNG, JPEG, WebP or GIF up to 3 MB, stored in the database.
- **Screens** (each store's managers): store, playlist, English/Arabic/both, and portrait for a TV mounted on its
  side. **New link** stops a TV on the old link; it goes back to showing a code.

Migration `124_signage.sql`.

### Restaurant mode

For cafés and restaurants: back office → **Restaurant**.

- **Tables** (each store): add one, or a run like T1 to T20, in areas such as Inside or Terrace. Once a store has
  tables, its tills show a **Tables** button with the floor: free tables, and busy ones with their total, guests,
  how long they have been open and who last changed them.
- **Bills on tables** are kept on the server, so every till and waiter in the store sees the same bill. Each save
  carries the version it was loaded at; when two tills change a bill at once, the till keeps both sets of items
  and says so. A table holds one open bill. **Move** takes the bill to a free table (in the audit log).
- **Send** puts what is new on a kitchen ticket: new items, more of an item, and items taken off (as a cancel).
  The ticket prints on the hub's printer if it has one and is saved for kitchen screens. Taking off an item the
  kitchen already has, or voiding a whole bill, needs a manager.
- **Split** lets one guest pay for some items (or part of a line) now; the rest stays on the table.
  Paying the whole bill closes it.
- **Choices** (head office): groups like Size (pick 1), Extras (pick any) or Cooking, with Arabic names and extra
  prices, given to products. The till asks for them when the item is added and prints them on the receipt.
- **Open bills**: what is open in the store now and not paid yet.

Tables need the connection to the cloud or the hub. Offline, the till still sells without a table. Service charge
and tips are in the next section. Migration `125_restaurant.sql`.

### Service charge and tips

Back office → **Restaurant → Service charge & tips** (the owner sets it, per store). Migration `130_service_charge_tips.sql`.

- **Service charge** is a share of the bill (say 10%), kept as the business's sales, with VAT on top of it. The
  till adds it as its own line after the goods and promotions, so VAT, the accounting journal, e-invoices and the
  printed receipt all treat it like any sale. **Charged on** is *table bills only* or *every sale*. Gift cards,
  delivery platform and online-store orders never carry it. A manager can take it off a bill (**Remove** on the
  totals; a cashier needs the manager PIN or the owner's approval from their phone). The server notes a bill
  that has no charge or a different rate in the audit log (`order.service_charge_removed` and `…_changed`).
- **A refund returns the charge** in proportion to the goods that come back, at the rate the sale had.
- **Tips** are given to a member of staff. The till asks at payment, with buttons for percentages of the bill
  (rounded to 25 fils), an amount of the guest's own, or none, and who it is for (the cashier by default). A tip is
  paid with the bill but is not in its total, not in sales and carries no VAT. It is held as a debt to staff:
  the day's journal credits **Tips owed to staff** (account key `tips`, code 2320), and cash, card and link payments
  all include it. Once a card or link payment is taken the tip is fixed. No tips on refunds.
- **Tips by staff** (same page): who was tipped how much over a range of days, for paying them out. Tips taken on
  a card were never in the drawer, so pay those from the business account.
- Receipts (printed, on screen and the digital page) show the charge as a share of the bill and the tip under the
  total, in English and Arabic. The Z and X reports show tips taken.

### Kitchen display

A tablet or TV in the kitchen shows the orders: back office → **Tills & devices** → add a device as a **Kitchen
screen**, then open the till app on it and enter the code. Tickets come in oldest first with a timer that turns
amber at 10 minutes and red at 20, and a beep for each new one.

- A ticket is what a table's **Send** put on it (new items, and cancels in red), or a sale paid at the counter in
  a store with tables ("Order 0042").
- Cooks tap items to tick them off, then **Ready**: the waiter sees "Food ready" on that table on the floor.
  **Picked up** clears it; **Recall** brings back one picked up in the last hour.
- Back office → Restaurant → Open bills shows the kitchen today: tickets, average and longest time to ready.

The screen needs the connection to the cloud (through the hub when there is one). Migration `126_kitchen.sql`.

#### Kitchen stations

Back office → **Restaurant → Kitchen stations** (head office edits; a store's manager can set their own screens).
Migration `131_kitchen_stations.sql`.

- **Stations** (Grill, Bar, Cold kitchen ...) belong to the business and are the same in every store. Send a
  **category** or a single **product** to a station; a product's own station wins over its category's (or its
  parent category's). One station can be marked **Gets everything else**; without one, an item with no station
  shows only on screens that show every station, and the page warns how many products that is.
- A **Send** at the till is split by station: one kitchen ticket for each station involved, so the grill sees only
  the burgers and the bar only the drinks. A send for one station stays a single ticket. The same send arriving
  twice (a retry) makes nothing the second time, even if the routing changed in between. Delivery platform orders
  are split the same way, and the platform is told the food is ready once every station has made its part.
- On the hub's printer a send prints **one slip per station**, with the station's name at the top. This uses the
  stations and routing the till has synced, so it works offline.
- Each **kitchen screen** shows the stations ticked for it (back office → Kitchen stations → Kitchen screens). With
  none ticked it is the *pass*: it shows every ticket, with the station named on each. A station's screen cannot
  tick off or bump another station's ticket. Deleting a station sends its products back to no station and puts its
  screens back on every ticket.
- *Open bills → Kitchen today* shows tickets and the average time to ready for each station.

### Ordering from the table (QR) and self-order kiosks

Back office → Restaurant → **QR & kiosks**. Both open the shop app (set `SHOP_URL`) and show the products that
are on the online menu (Online store → Products), with their choices, in English and Arabic.

- **Table QR codes**: make and print one per table. A guest scans it, picks items and sends the order; the till
  shows "Guest order" on that table and under Online orders. **Add to the bill** puts it on the table's bill
  (then **Send** for the kitchen); **Don't take** tells the guest to order with the staff. With ordering
  switched off the QR code shows the menu only. **New code** stops an old QR code.
- **Kiosks**: add one and open its link on a tablet. Guests order and get a number; the cashier takes payment
  from Online orders and the kitchen gets the ticket under that number. A kiosk starts again after 90 seconds
  without a touch.

Limits: 3 orders waiting per table, 60 an hour per network. Migration `127_dine_in.sql`.

#### Paying by card on the kiosk

Back office → Tills & devices → **Add terminal** → *Stands at: A self-order kiosk* (one terminal per kiosk; real
providers are added as adapters, today only the simulator). The kiosk then offers **Pay by card** (and **Pay at
the counter**, unless you untick *Guests can also pay at the counter* under Restaurant → QR & kiosks).

- The amount is the order's total on the server, never sent by the kiosk page. The kiosk follows the payment
  by polling; a payment id made on the page means a double tap or a retry is one charge, and the database allows
  one charge going or done per order. One guest at a time uses the card machine.
- When the card is **approved** the order is paid and goes to the kitchen at once (under its number, split by
  kitchen station); Ready on the kitchen screen shows "ready" on the kiosk. This is finished by whichever asks first:
  the kiosk, the till's order list, or a background check every 15 seconds, so a closed kiosk page loses nothing.
- Declined or cancelled: the order stays waiting; the guest can try again, pay at the counter (if allowed) or cancel.
  A kiosk that takes card only drops unpaid orders older than 30 minutes from its waiting limit.
- On the till, Online orders shows **Paid by card** with the card; **Record sale** creates the sale with that card
  payment (same order id, no second charge, no new kitchen ticket) so it is on the books and can be refunded to
  the card from any till with a terminal. A kiosk card payment no till recorded is listed under *Needs a look*
  after 3 hours (and in the owner's alerts). An order with a card payment cannot be cancelled: record the sale and refund.

Migration `132_kiosk_card_payment.sql`.

### Delivery platforms (Talabat, Deliveroo, Careem, Noon Food)

Back office → **Delivery**. Connect each branch's platform account (head office only): the platform's branch id,
commission, a menu markup and the usual preparation time. Each connection gets an **order address**
(`PUBLIC_URL/delivery-api/<id>`) and a **signing secret** to give the platform or the integration partner.
The menu sent is the online menu (Online store → Products) with choices; markup prices round up to 0.50.

On the till, new orders beep under **Online orders** with the time left to accept. **Accept** (with "ready in")
tells the platform and sends the ticket to the kitchen; **Turn down** asks why. Ready on the kitchen screen (or
**Packed and ready**) tells the platform to send the rider. **Rider collected** rings the sale up paid by the
**Delivery platform** method, so VAT, stock, receipts and e-invoices work as usual. **Busy** pauses new orders for
15 to 60 minutes; **Sold out** hides an item for an hour or until turned back on. A platform's cancellation shows
on the kitchen screen. Delivery → Payouts adds up sales, commission and payout per platform.

The platform calls `POST /delivery-api/<id>` with JSON and a `POS-Signature: t=<unix seconds>,v1=<hex
HMAC-SHA256 of "<t>.<body>">` header (calls older than 5 minutes are refused). Amounts are fils with VAT:

```json
{ "type": "order.created", "order": { "id": "tb-1001", "code": "4471", "customerName": "Aisha", "note": "Napkins",
  "acceptBy": "2026-11-26T20:30:00Z", "total": 1300,
  "items": [{ "posId": "<our item id, from the menu>", "sku": "optional", "name": "Water", "qty": 2, "price": 200,
              "modifiers": [{ "name": "Large", "price": 200 }], "note": "No ice" }] } }
{ "type": "order.cancelled", "orderId": "tb-1001", "reason": "Customer cancelled" }
{ "type": "order.rider", "orderId": "tb-1001", "riderName": "Imran", "arrivesAt": "2026-11-26T20:34:00Z" }
```

We call the connection's own address, signed the same way, with `order.accepted` (`prepMinutes`),
`order.rejected` (`reason`), `order.ready`, `menu.updated`, `items.availability` and `store.status`. Without that
address nothing is sent and each call shows as "Not sent" under Delivery → Activity, so a store can try it all
(and send **Test order**s) before going live. Each platform's own API needs a partner account; until then this
format is what an integration partner (or a small bridge) maps to. Migration `128_delivery.sql`.

### Scales and labels

Back office, **Scales & labels** (`#/labels`), the **Scale item code** field on a product, and on the
till Menu → **Scale** and the weigh screen.

- **Labels from a label-printing scale:** the scale prints an EAN-13 such as `21 00042 01250 9`: a prefix,
  the product's scale item code (PLU), then the weight in grams or the price in fils. The till reads these
  when scanned. The usual rules come set up (`21` = weight, `22` = price, 5-digit code); the owner can
  change them per business (a prefix of 1 to 3 digits starting with 2, a 4 to 6 digit code, and at least
  4 digits left for the weight or price). The rules go to the
  tills with the catalog.
- **What the till does with one:** a weight label on a kg product adds that weight; a price label on a
  unit product adds 1 at the label price; a price label on a kg product works out the weight, with the
  unit price nudged so the line comes to exactly the label price. Quantity and price on these lines cannot
  be changed (a discount still can). A code no product has, or a weight label on a product sold by the
  piece, shows a message instead of adding anything.
- **Scale item code:** one per product, digits only, stored without leading zeros (`0042` is `42`), never
  shared by two products. The CSV export and import carry it as `scale_code`. The demo Bananas and
  Tomatoes have codes 1 and 2.
- **A scale on the till PC:** Menu → Scale connects a scale on a serial or USB port (Chrome or Edge, Web
  Serial). Pick the speed and whether the scale sends by itself or is asked with `W`, `ENQ` or `P`. It
  understands the common `ST,GS,+  1.250kg` style and the Mettler Toledo SICS `S S` lines, in kg or g;
  lb is ignored. The weigh screen shows the live weight and price, and a button adds the weight once it is steady. The settings are
  kept on that till, and it reconnects by itself next time.
- **Printing labels:** pick products (search, a category, or all), how many of each, and a layout: A4
  sheets of 24 (63.5 x 33.9 mm, the common 3 x 8 sticker sheet) or a 50 x 30 mm label roll. Each label has
  the name, price and barcode: EAN-13 for a retail barcode, Code 128 for anything else. Print from the
  browser; set the margins to none and the scale to 100%.
- Migration `090_scales.sql`.

### Multi-store head office

Back office **Stores** (`#/stores`, shown once there are two stores), the **Works at** choice on a person,
the **By store** box on a product and **Who runs this store** in Settings.

- **Stores side by side:** sales for any dates against the same number of days before (with the change in
  %), bills, average bill, refunds, stock at cost, transfers on the way or waiting to be sent, and tills
  online and shifts open. Highest sales first, a total row, and a CSV download. Dashboard and Reports can
  show one store or all of them.
- **Store managers:** a manager given some stores (**Works at → Only these stores**) sees only those
  stores' bills, dashboard, reports, stock, purchase orders, counts, transfers, tills and staff. The
  catalog, prices, offers, price lists, loyalty, accounting, e-invoicing, the audit log and the daily email
  stay with head office (owners and managers with every store). A store manager can add cashiers only to
  their own stores.
- **Cashiers per store:** someone limited to some stores goes to the other stores' tills as switched off,
  so their PIN only works where they work. Moving them reaches the tills on the next sync.
- **Central catalog, store overrides:** each product has a **By store** box: untick **Sold here** to take it
  off that store's tills (stock and past sales stay), or type the store's own price. A store price goes on
  that store's price list; a store without one gets a list called "*Store name* prices". A list shared with
  other stores or customers is changed on the Price lists page instead, so one store's edit never moves
  another's price.
- **Transfers between stores:** a store manager can send stock from their store or ask another store for
  it (a draft that store sends). Only the sending store sends or calls back a sent transfer; only the
  receiving store receives it.
- **Franchise royalties:** a store can be a franchise with a franchisee, a royalty % and a marketing fee %.
  **Stores → Franchise royalties** shows what each franchise owes for any dates: a share of net sales
  before VAT, after discounts and refunds, without gift cards sold. CSV download.
- Migration `100_multi_store.sql`.

### New businesses and plans

- **Sign-up:** *Start a free trial* on the back office sign-in page (`#/signup`). One form creates the
  business with:
  - a 14-day trial on the Growth plan;
  - one store with register *Counter 1*, its receipt code taken from the emirate (e.g. `SHJ1`);
  - UAE VAT rates (standard, zero rated, exempt) and Cash, Card and Card (manual terminal);
  - the owner, with a password for the back office and a PIN for the till;
  - the categories of the chosen kind of shop (grocery, fashion, electronics, cosmetics, pharmacy,
    other), with sample products if wanted (no barcodes, so they never clash with real ones).

  It signs the owner straight in. A network can sign up at most 5 times an hour.
- **Plans:** Starter (1 store, 2 registers), Growth (3 stores, 10 registers) and Pro (no limits).
  - Adding a store or register beyond the plan is refused, with a message to move up.
  - Settings shows the plan, its status and usage, and **Add store**.
  - The back office shows a banner in the last week of a trial, or when a payment is overdue.
  - There is no online payment yet; plans are changed from the platform console.

### Platform console

The operator's own console, at `#/platform` on the back office address. It has its own staff and
sign-in, separate from every business. Create the first admin with:

```bash
pnpm --filter @pos/api platform-admin you@company.ae "Your Name"   # prints a password
```

The demo seed also creates `admin@platform.test` / `demo1234demo`.

- **Overview:** monthly revenue, trials, sign-ups, tills online, sales in the last 24 hours, and
  system health. Health covers database latency, card payments without an answer, stuck or failed
  e-invoices, and bills with a total mismatch.
- **Businesses:** search by name or owner email and filter by status. Each business shows its plan,
  stores and tills, owners, sales, notes and a history of everything staff changed.
- **Plan and status** (admins only). Support staff can only extend a trial and keep notes.
  - *Paused* or *Closed* signs the business out of the back office and stops new devices from
    pairing.
  - Tills already paired keep selling and syncing, so no sale is ever lost.
- **Sign in to help:** opens the business's back office as its owner for 60 minutes, in a new tab,
  with a reason.
  - The business sees a banner while it lasts.
  - It also sees `support.sign_in` and every change marked with the support person in its own
    audit log.
- **Plans** (edit price and limits) and **Team** (admins and support staff; switching someone off
  signs them out at once).

### Card terminal

Link a card terminal to a register in the back office (Tills & devices → Card terminals). The till's
**Card** button then sends the amount to the terminal, so the cashier never types it; **Card (manual
terminal)** stays for a separate machine confirmed by hand. A card payment needs the internet, through
the hub or direct; the hub never queues one.

- **Never charged twice.** The till makes the payment id and saves it before sending. If the answer is
  lost the payment shows *No answer* and is checked again by the same id, never re-sent as a new charge.
- **Cancel on terminal** stops a payment still waiting. If the customer already paid, the answer is
  Approved and the payment is kept.
- **Refunds** of a sale paid on the terminal go back to the same card, never more than was paid.
- **Charged but no sale** (the till closed while the customer paid): a banner on the till offers
  *Refund to card*, or *Already sorted* with a manager PIN, which the server records.
- **Reconciliation:** the back office lists every card payment with card, auth code and bill.
  *Needs a look* shows charges older than 10 minutes that are on no bill and were not refunded or
  sorted, and payments that never got an answer.

Only the **simulator** provider is built in, for testing and demos; real providers (Network
International, Magnati, Geidea and others) are added as adapters in `apps/api/src/payments` once a
merchant agreement gives API access. The simulator waits `CARD_SIMULATOR_DELAY_MS` (default 3000) as
if the customer were tapping, and picks the outcome from the amount's last two fils digits:

| Amount ends in | Outcome |
| --- | --- |
| `.13` | Declined, insufficient funds |
| `.14` | Slow customer (4 times the wait), useful to try Cancel |
| `.15` | The start request is lost, then the check finds it approved |
| `.16` | The first two status checks fail, then approved |
| `.17` | Approved, paid with Apple Pay |
| `.18` | Approved, paid with Google Pay |
| anything else | Approved |

A payment made with a phone or watch wallet (Apple Pay, Google Pay, Samsung Pay) is stored with the
card payment and shown on the receipt and in the back office.

### Tabby, Tamara and pay by link

The customer pays on their own phone at the till. Turn the providers on in the back office
(**Online payments**, owner only); each one becomes a payment method on the tills at the next sync.

- **Tabby** (4 payments) and **Tamara** (3 payments) are buy now, pay later; the store is paid in full
  by the provider. They take bills between the smallest and largest amount set in Online payments
  (default AED 100 to AED 5,000).
- **Pay by link** is a card payment page (Visa, Mastercard, Apple Pay, Google Pay).
- The till shows a QR code, also on the customer display, and can text the link by SMS or WhatsApp.
  It asks the server every 2 seconds and adds the payment once the provider says it is paid. A link
  stays open for 15 minutes (setting), then expires.
- **Never charged twice.** The till makes the link id, so pressing again gives the same link.
  A final answer is never overwritten: a link paid just as the cashier cancels stays paid.
- **Refunds** of a sale paid this way go back to the same Tabby, Tamara or card payment, never more
  than is left on it.
- **Paid but no sale:** *Needs a look* in Online payments lists paid links older than 10 minutes that
  are on no bill. The owner can give the money back, or a manager can mark it sorted.

Until the business has its merchant accounts, every provider runs on the **simulator**: the link
opens our own test checkout at `PUBLIC_URL/pay/<token>` with Pay and Decline buttons, and the back
office shows *Test mode*. A refund of an amount ending in `.13` is refused, to try that path. Real
Tabby, Tamara and payment gateway adapters go in `apps/api/src/payments/links.ts`.

### Accounting export

Back office, **Accounting** (`#/accounting`):

- **Daily journals**: each store day becomes one balanced journal. Payments received are debited to cash, card clearing (or a per-method account), gift card, store credit or loyalty accounts; sales net of VAT are credited by VAT type; VAT output, cash rounding, refunds (sales returns), cash paid in/out and till over/short each get their own line. Anything left over (payments not matching bill totals) goes to the rounding account with a warning.
- **Exports**: Xero manual journals (tax-exclusive lines with Xero tax rate names, so Xero posts the VAT and it lands on Xero's VAT return; per-line rounding differences go to the rounding account), QuickBooks Online journal entries, Zoho Books manual journals, and a plain debit/credit CSV. Sales, VAT and payments day listings for the accountant. Every journal export is logged, and the page warns when dates were already exported.
- **VAT return**: the FTA VAT 201 boxes. Box 1a-1g by store emirate (set per store, falling back to the e-invoicing emirate), 4 zero rated, 5 exempt, 8 totals; box 9 from stock received in the POS at the purchase order VAT rate, plus other expenses typed in; 12-14 net VAT. Download as CSV.
- **Accounts**: the owner maps every line to their chart of accounts (code for Xero, name for QuickBooks and Zoho Books), sets the date format and Xero tax rate names. Migration `060_accounting.sql`.

Check the first import against bank and card statements and import as drafts; the account codes, Xero tax rate names and import column mapping must match the business's own setup.

### Owner app and daily email

Open http://localhost:5175 on a phone (or **Add to Home Screen**) and sign in with the back office
login. Four tabs:

- **Today:** sales so far per store, refreshed every 30 seconds; by hour, cash vs card, which tills
  have a shift open (and which have gone quiet), best sellers and the latest bills.
- **Alerts:** what needs a look, most urgent first: approval requests, card payments not on a bill,
  e-invoices not accepted, shifts closed AED 10 or more over or short, tills with an open shift that
  have not synced for 15 minutes, bills whose total differs from the till, low stock, and a daily
  email that could not be sent.
- **Approvals:** a till can ask for remote approval (`POST /approvals` with its own request id, then
  poll `GET /approvals/:id`, or cancel). The request shows here with a countdown (10 minutes by
  default); the owner or a manager approves or denies it, with an optional note for the cashier.
  With notifications on, a new request shows a phone notification while the app is open or in the
  background, and the app icon shows the count.
- **Reports:** any day's summary, a preview of the email, **Email me this**, and the daily email
  settings.

The **daily summary email** goes out each morning (08:00 shop time by default) and covers the day
before: sales against the same weekday last week, bills and average, VAT, refunds, things that need
attention, stores, payments, best sellers, cashiers, shifts closed with over/short, busiest hour and
approvals. Owners get it unless they turn it off; managers can turn it on for themselves; the owner can
add up to 10 more addresses (e.g. the accountant), change the hour or switch it off. Each business and
day is sent once, even with several API servers, and retried 5 times over about an hour and a quarter
before the owner app shows it as failed.

Mail settings on the API server:

| Variable | Meaning |
| --- | --- |
| `SMTP_URL` | Any SMTP server, e.g. `smtps://user:pass@email-smtp.me-central-1.amazonaws.com:465`. Without it, emails are only written to the log. |
| `MAIL_FROM` | Sender, e.g. `Daily summary <reports@yourdomain.ae>`. |
| `OWNER_APP_URL` | Link to the owner app in the email. |

Build the owner app with `VITE_API_URL` when the API is on another address, and
`VITE_BACKOFFICE_URL` to link alerts to the back office pages that deal with them.

### Public API and webhooks

Back office → **Developers** lets the owner connect other apps (online shop, ERP, accounting,
delivery):

- **API keys** with scopes (`products:read`, `orders:read`, `inventory:write` …), a per-key limit of
  requests a minute (120 by default, `429` with `Retry-After` above it) and an optional end date. The
  key is shown once; only its SHA-256 is stored. Changes made with a key are audited under the key's name.
- **REST API** under `/v1`: stores, products (list, get, add, change), customers, orders with lines
  and payments, stock per store and adjustments, daily sales. Lists use cursors and `updatedSince`
  (`syncedSince` for orders, since offline tills sync late). POSTs take an `Idempotency-Key`.
- **Docs:** `GET /docs` (readable page) and `GET /v1/openapi.json` (OpenAPI 3.1).
- **Webhooks** for `order.created`, `order.refunded`, `customer.*`, `product.*`, `stock.low` and
  `session.closed`. Events are queued in the same transaction as the change, sent by a worker in the
  API process with a `POS-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")` header, retried 8 times over
  about 2 days, and the endpoint is turned off after 3 days of failures. Every try is in the delivery
  log, and the owner can send a test event or resend any delivery.

Webhook addresses must be public `https`; private, loopback and cloud metadata addresses are refused,
also after DNS, and redirects are not followed. For local testing only:

| Variable | Meaning |
| --- | --- |
| `WEBHOOK_ALLOW_HTTP=1` | Allow `http://` webhook addresses. |
| `WEBHOOK_ALLOW_PRIVATE=1` | Allow private and local addresses, e.g. a receiver on your own PC. |
| `PUBLIC_API_URL` | Server address shown in the OpenAPI document. |

### With a store hub

```bash
cp apps/hub/.env.example apps/hub/.env
CLOUD_URL=http://localhost:3000 PRINTER_HOST=192.168.1.50 pnpm dev:hub   # http://localhost:4100
```

On the pairing screen, set the server to the hub (`http://<hub-pc>:4100`) instead of the cloud.
Pairing needs the internet once; after that the till works through the hub with or without it.
The status pill shows `Online · hub`, or `Internet down · N waiting at hub` while the hub is queueing.

What the hub does:

- **Internet up:** forwards every call. Writes go straight to the cloud so the till sees the real answer.
- **Internet down:** accepts orders, shift open/close, cash moves and new customers into its SQLite
  queue and answers like the cloud would (`queued: true`). It serves the catalog and shift state from
  its own copy, and finds receipts and customers from any till in the shop (for refunds).
- **Back up:** sends the queue oldest first, every 5 seconds. Orders are keyed by their UUID, so a
  retry anywhere is a duplicate, never a second sale. Anything the cloud refuses is kept at
  `GET /hub/rejections` and shown on the tills as "N rejected at hub".
- **Printer:** `POST /hub/print` sends the receipt to a network printer on port 9100 (Epson, Star,
  Xprinter, Rongta in raw mode). After a sale the till prints by itself and a cash sale opens the
  drawer. Menu → Open drawer asks for a manager PIN. Receipts print in English and Arabic by default
  (Menu → Printed receipts switches a till to English only). Printer fonts have no Arabic, so the
  till draws the text with the bundled Noto Sans Arabic and sends it as raster images (ESC/POS
  `GS v 0`); barcodes and QR codes stay native. Plain-English documents still print as text.

The hub's data folder holds device tokens, so keep it on the store PC.

## Tests

```bash
pnpm test        # core engine, ESC/POS, API, back office API and hub integration (need Postgres), till logic
pnpm typecheck
```

API tests use `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5432/pos_test`) and
recreate its schema on each run. Hub tests create and use a `pos_hub_test` database next to it; they run
the real API, switch it off mid-shift, and check that every sale reaches it exactly once.

## Key design rules

- **Money is integer fils.** Never floats. VAT is rounded per line, half away from zero, so a refund
  reverses a sale to the fil.
- **The till writes locally first.** Every sale, shift event and cash move goes into IndexedDB and an
  outbox in one transaction, then syncs in order.
- **Order ids are UUIDs made on the device.** The server upserts by id, so retries never duplicate.
- **Receipt numbers are made on the device** as `STORE-REGISTER-SHIFT-ORDER` (e.g. `DXB1-R1-0005-0012`).
- **The server recomputes totals** with the same engine. A mismatch is stored and flagged, never dropped,
  because the customer has already paid.
- **Stock is a ledger** of moves, so sales from many offline tills simply add up.

## Next

Real card terminal providers, online subscription billing, loyalty tiers, web push for the owner app, purchasing,
Windows/Android packaging. See the roadmap in the PRD.
