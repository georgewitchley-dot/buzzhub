package server

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/auth"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

// Driver dispatch with live location, and the self-order kiosk (delivery.js).

func init() { modules = append(modules, (*App).registerDelivery) }

type deliveryPoint struct{ Lat, Lng float64 }

func deliveryKm(a, b deliveryPoint) float64 {
	const R = 6371
	r := func(x float64) float64 { return x * math.Pi / 180 }
	d := math.Pow(math.Sin(r(b.Lat-a.Lat)/2), 2) + math.Cos(r(a.Lat))*math.Cos(r(b.Lat))*math.Pow(math.Sin(r(b.Lng-a.Lng)/2), 2)
	return 2 * R * math.Asin(math.Sqrt(d))
}

var deliveryGeo = struct {
	sync.Mutex
	m map[string]*deliveryPoint
}{m: map[string]*deliveryPoint{}}

// deliveryGeocode looks an address up on OpenStreetMap (nil when unknown or unreachable).
func deliveryGeocode(ctx context.Context, address string) *deliveryPoint {
	if address == "" {
		return nil
	}
	deliveryGeo.Lock()
	hit, ok := deliveryGeo.m[address]
	deliveryGeo.Unlock()
	if ok {
		return hit
	}
	cctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, "GET", "https://nominatim.openstreetmap.org/search?format=json&limit=1&q="+deliveryEncodeURI(address), nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "BuzzHub/1.0 (restaurant delivery)")
	req.Header.Set("Accept-Language", "en")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	var j []map[string]any
	if err := json.NewDecoder(res.Body).Decode(&j); err != nil {
		return nil
	}
	hit = nil
	if len(j) > 0 {
		lat, _ := strconv.ParseFloat(fmt.Sprint(j[0]["lat"]), 64)
		lng, _ := strconv.ParseFloat(fmt.Sprint(j[0]["lon"]), 64)
		hit = &deliveryPoint{lat, lng}
	}
	deliveryGeo.Lock()
	deliveryGeo.m[address] = hit
	deliveryGeo.Unlock()
	return hit
}

// deliveryEncodeURI is encodeURIComponent.
func deliveryEncodeURI(s string) string {
	e := url.QueryEscape(s)
	e = strings.ReplaceAll(e, "+", "%20")
	for _, k := range []string{"!", "'", "(", ")", "*"} {
		e = strings.ReplaceAll(e, url.QueryEscape(k), k)
	}
	return e
}

func (c *C) deliveryView(orderID any) (any, error) {
	if !truthy(orderID) {
		return nil, nil
	}
	o, err := c.One(`SELECT * FROM orders WHERE id = ?`, orderID)
	if err != nil || o == nil || str(o["fulfillment"]) != "delivery" {
		return nil, err
	}
	var d store.Row
	if truthy(o["driver_id"]) {
		if d, err = c.One(`SELECT u.name, p.lat, p.lng, p.at FROM users u LEFT JOIN driver_pos p ON p.user_id = u.id WHERE u.id = ?`, o["driver_id"]); err != nil {
			return nil, err
		}
	}
	status := "waiting"
	switch {
	case truthy(o["delivered_at"]):
		status = "delivered"
	case truthy(o["out_at"]):
		status = "out"
	case truthy(o["driver_id"]):
		status = "assigned"
	}
	fresh := d != nil && truthy(d["at"]) && time.Now().UnixMilli()-parseTS(str(d["at"])).UnixMilli() < 5*60_000
	var drop any
	var dp deliveryPoint
	if o["drop_lat"] != nil {
		dp = deliveryPoint{f64(o["drop_lat"]), f64(o["drop_lng"])}
		drop = M{"lat": o["drop_lat"], "lng": o["drop_lng"]}
	}
	var eta, dist, driver, dropOut any
	if status == "out" && fresh && drop != nil {
		km := deliveryKm(deliveryPoint{f64(d["lat"]), f64(d["lng"])}, dp)
		eta = int64(math.Max(1, float64(roundJS(km/28*60*1.3))))
		dist = float64(roundJS(km*10)) / 10
	}
	if status == "out" && fresh {
		driver = M{"lat": d["lat"], "lng": d["lng"]}
	}
	if status == "out" {
		dropOut = drop
	}
	var name any
	if d != nil && truthy(d["name"]) {
		name = orNil(strings.Split(str(d["name"]), " ")[0])
	}
	return M{"status": status, "driverName": name, "driver": driver, "drop": dropOut, "etaMinutes": eta, "distanceKm": dist}, nil
}

func (c *C) deliverySetDrop(o store.Row) error {
	if o["drop_lat"] != nil {
		return nil
	}
	if g := deliveryGeocode(c.Ctx, str(o["delivery_address"])); g != nil {
		_, err := c.Run(`UPDATE orders SET drop_lat = ?, drop_lng = ? WHERE id = ?`, g.Lat, g.Lng, o["id"])
		return err
	}
	return nil
}

func deliveryIsMgr(u *auth.User) bool { return u.Role == "manager" || u.Role == "owner" }

var deliveryLastPush = struct {
	sync.Mutex
	m map[string]int64
}{m: map[string]int64{}}

func (c *C) deliveryKiosk() deliveryClaims {
	p, ok := c.a.sess.VerifyDevice("kiosk", c.R.Header.Get("X-Kiosk"))
	if !ok {
		return nil
	}
	v := c.S()["kiosk_version"]
	if v == "" {
		v = "1"
	}
	if fmt.Sprint(p["loc"]) != c.Slug() || printClaimStr(p["v"]) != v {
		return nil
	}
	return p
}

type deliveryClaims = map[string]any

func deliveryNeedKiosk(c *C) (map[string]any, error) {
	k := c.deliveryKiosk()
	if k == nil {
		return nil, fail(401, "This kiosk is signed out. A manager needs to start it again.")
	}
	return k, nil
}

func (a *App) registerDelivery(rt *router) {
	a.G["deliveryView"] = func(c *C, args ...any) (any, error) {
		var id any
		if len(args) > 0 {
			id = args[0]
		}
		return c.deliveryView(id)
	}
	a.G["geocode"] = func(c *C, args ...any) (any, error) {
		g := deliveryGeocode(c.Ctx, str(args[0]))
		if g == nil {
			return nil, nil
		}
		return M{"lat": g.Lat, "lng": g.Lng}, nil
	}
	guestOf := func(c *C, o store.Row) (store.Row, error) {
		if !truthy(o["guest_id"]) {
			return nil, nil
		}
		return c.One(`SELECT * FROM guests WHERE id = ?`, o["guest_id"])
	}

	/* ================= Drivers ================= */
	rt.staff("PUT /users/{id}/driver", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("driver", valid.Bool()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE users SET is_driver = ? WHERE id = ?`, b01(b["driver"]), id); err != nil {
			return err
		}
		act := "driver.off"
		if truthy(b["driver"]) {
			act = "driver.on"
		}
		if err := c.Audit(act, "user "+c.Param("id")); err != nil {
			return err
		}
		return c.OK()
	})
	rt.staff("GET /deliveries", "staff", func(c *C) error {
		isDriver, err := c.Val(`SELECT is_driver FROM users WHERE id = ?`, c.U.ID)
		if err != nil && !store.IsNoRows(err) {
			return err
		}
		rows, err := c.All(`SELECT o.id, o.number, o.status, o.customer_name, o.delivery_address, o.contact_phone, o.order_notes, o.total_cents, o.subtotal_cents, o.discount_cents, o.tax_cents, o.fee_cents, o.gift_cents, o.prepaid, o.paid_at,
        o.driver_id, o.out_at, o.delivered_at, o.ready_at, o.created_at, u.name driver_name,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) lines
      FROM orders o LEFT JOIN users u ON u.id = o.driver_id
      WHERE o.fulfillment = 'delivery' AND o.status <> 'void' AND (o.delivered_at IS NULL OR o.delivered_at > datetime('now','-3 hours')) ORDER BY o.id DESC LIMIT 60`)
		if err != nil {
			return err
		}
		drivers, err := c.All(`SELECT u.id, u.name, p.lat, p.lng, p.at, (SELECT COUNT(*) FROM orders o WHERE o.driver_id = u.id AND o.delivered_at IS NULL AND o.status <> 'void') active FROM users u LEFT JOIN driver_pos p ON p.user_id = u.id WHERE u.active = 1 AND u.is_driver = 1 ORDER BY u.name`)
		if err != nil {
			return err
		}
		list, visible, mine := []M{}, []M{}, []M{}
		for _, o := range rows {
			m := M{}
			for k, v := range o {
				m[k] = v
			}
			due := int64(0)
			if !truthy(o["prepaid"]) && !truthy(o["paid_at"]) {
				due = dueOf(o)
			}
			m["dueCents"] = due
			var maps any
			if truthy(o["delivery_address"]) {
				maps = "https://www.google.com/maps/dir/?api=1&destination=" + deliveryEncodeURI(str(o["delivery_address"]))
			}
			m["mapsUrl"] = maps
			list = append(list, m)
			isMine := o["driver_id"] != nil && i64(o["driver_id"]) == c.U.ID
			if deliveryIsMgr(c.U) || isMine {
				visible = append(visible, m)
			}
			if isMine && !truthy(o["delivered_at"]) {
				mine = append(mine, m)
			}
		}
		return c.JSON(M{"isDriver": truthy(isDriver), "canDispatch": deliveryIsMgr(c.U), "orders": visible, "mine": mine, "drivers": drivers})
	})
	rt.staff("POST /orders/{id}/assign", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("driverId", valid.Int().Nullable()))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ? AND fulfillment = 'delivery'`, id)
		if err != nil {
			return err
		}
		if o == nil || truthy(o["delivered_at"]) || str(o["status"]) == "void" {
			return conflict("This delivery is closed")
		}
		driverID := b["driverId"]
		if truthy(driverID) {
			ok, err := c.One(`SELECT 1 FROM users WHERE id = ? AND is_driver = 1 AND active = 1`, driverID)
			if err != nil {
				return err
			}
			if ok == nil {
				return bad("Pick a driver")
			}
		}
		if _, err := c.Run(`UPDATE orders SET driver_id = ? WHERE id = ?`, driverID, o["id"]); err != nil {
			return err
		}
		who := "none"
		if truthy(driverID) {
			if err := c.deliverySetDrop(o); err != nil {
				return err
			}
			did := i64(driverID)
			c.Emit("user:"+itoa(did), "delivery:assigned", M{"number": o["number"]})
			c.a.pushToUsers(c.Ctx, c.Tx, []string{"staff", "manager", "owner"}, M{"title": "New delivery", "body": fmt.Sprintf("Order #%v: %s", o["number"], str(o["delivery_address"])), "tag": fmt.Sprintf("drv-%v", o["id"]), "url": "/deliveries"}, did)
			who = itoa(did)
		}
		if err := c.Audit("delivery.assign", fmt.Sprintf("#%v → %s", o["number"], who)); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})
	rt.staff("POST /orders/{id}/out", "staff", func(c *C) error {
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ? AND fulfillment = 'delivery'`, id)
		if err != nil {
			return err
		}
		if o == nil || truthy(o["delivered_at"]) {
			return conflict("This delivery is closed")
		}
		if !truthy(o["driver_id"]) {
			if _, err := c.Run(`UPDATE orders SET driver_id = ? WHERE id = ?`, c.U.ID, o["id"]); err != nil {
				return err
			}
		} else if i64(o["driver_id"]) != c.U.ID && !deliveryIsMgr(c.U) {
			return forbidden("This delivery is assigned to someone else")
		}
		if err := c.deliverySetDrop(o); err != nil {
			return err
		}
		now := store.Now()
		if _, err := c.Run(`UPDATE orders SET out_at = ?, status = CASE WHEN status IN ('sent','open') THEN 'ready' ELSE status END, ready_at = COALESCE(ready_at, ?) WHERE id = ?`, now, now, o["id"]); err != nil {
			return err
		}
		g, err := guestOf(c, o)
		if err != nil {
			return err
		}
		if g != nil {
			c.a.pushToGuest(c.Ctx, c.Tx, i64(g["id"]), M{"title": c.S()["business_name"] + ": on its way", "body": fmt.Sprintf("%s is bringing order #%v. Tap to watch it arrive.", strings.Split(c.U.Name, " ")[0], o["number"]), "tag": "delivery", "url": "/b/" + str(g["token"])})
			if err := c.pushGuest(i64(g["id"])); err != nil {
				return err
			}
		}
		if err := c.Audit("delivery.out", fmt.Sprintf("#%v", o["number"])); err != nil {
			return err
		}
		c.Notify("orders")
		return c.OK()
	})
	rt.staff("POST /orders/{id}/delivered", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("method", valid.Enum("cash", "card", "other").Optional(), "tipCents", valid.Int().Min(0).Max(100000).Default(0)))
		if err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		o, err := c.One(`SELECT * FROM orders WHERE id = ? AND fulfillment = 'delivery'`, id)
		if err != nil {
			return err
		}
		if o == nil || truthy(o["delivered_at"]) {
			return conflict("Already delivered")
		}
		if !(o["driver_id"] != nil && i64(o["driver_id"]) == c.U.ID) && !deliveryIsMgr(c.U) {
			return forbidden("This delivery is assigned to someone else")
		}
		if c.Has("needsSignature") {
			need, err := c.G("needsSignature", o)
			if err != nil {
				return err
			}
			if truthy(need) {
				return failX(409, "Get the customer to sign first", M{"needsSignature": true})
			}
		}
		t := store.Now()
		tip := i64(b["tipCents"])
		if truthy(o["prepaid"]) || truthy(o["paid_at"]) {
			if _, err := c.Run(`UPDATE orders SET delivered_at = ?, status = 'paid' WHERE id = ?`, t, o["id"]); err != nil {
				return err
			}
			if _, err := c.G("doorTip", o, tip, c.U); err != nil {
				return err
			}
		} else {
			if !truthy(b["method"]) {
				return bad("How did they pay? Pick cash, card or other.")
			}
			total := i64(o["subtotal_cents"]) - i64(o["discount_cents"]) + i64(o["tax_cents"]) + i64(o["fee_cents"]) + tip
			if _, err := c.Run(`UPDATE orders SET delivered_at = ?, status = 'paid', paid_at = ?, payment_method = ?, tip_cents = ?, total_cents = ? WHERE id = ?`, t, t, b["method"], tip, total, o["id"]); err != nil {
				return err
			}
			if err := c.watchBigTicket("order", total, fmt.Sprintf("Order #%v", o["number"])); err != nil {
				return err
			}
		}
		g, err := guestOf(c, o)
		if err != nil {
			return err
		}
		if g != nil {
			if _, err := c.Run(`UPDATE guests SET status = 'done', closed_at = ? WHERE id = ? AND status IN ('waiting','buzzed','acknowledged')`, t, g["id"]); err != nil {
				return err
			}
			if err := c.pushGuest(i64(g["id"])); err != nil {
				return err
			}
		}
		how := ""
		if truthy(b["method"]) {
			how = " collected " + str(b["method"])
		}
		if err := c.Audit("delivery.done", fmt.Sprintf("#%v%s", o["number"], how)); err != nil {
			return err
		}
		if c.Has("afterDelivered") {
			fresh, err := c.Get(`SELECT * FROM orders WHERE id = ?`, o["id"])
			if err != nil {
				return err
			}
			if _, err := c.G("afterDelivered", fresh); err != nil {
				return err
			}
		}
		c.Notify("orders")
		c.Notify("guests")
		return c.OK()
	})
	rt.staff("POST /driver/location", "staff", func(c *C) error {
		b, err := c.Body(valid.Ordered("lat", valid.Number().Min(-90).Max(90), "lng", valid.Number().Min(-180).Max(180)))
		if err != nil {
			return err
		}
		if _, err := c.Run(`INSERT INTO driver_pos (user_id, lat, lng, at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, at = excluded.at`, c.U.ID, b["lat"], b["lng"], store.Now()); err != nil {
			return err
		}
		out, err := c.All(`SELECT guest_id FROM orders WHERE driver_id = ? AND out_at IS NOT NULL AND delivered_at IS NULL AND guest_id IS NOT NULL`, c.U.ID)
		if err != nil {
			return err
		}
		k := c.Slug() + ":" + itoa(c.U.ID)
		deliveryLastPush.Lock()
		due := nowMs()-deliveryLastPush.m[k] > 8000
		if due {
			deliveryLastPush.m[k] = nowMs()
		}
		deliveryLastPush.Unlock()
		if due {
			for _, x := range out {
				if err := c.pushGuest(i64(x["guest_id"])); err != nil {
					return err
				}
			}
			c.Emit("owners", "driver:pos", M{"id": c.U.ID, "lat": b["lat"], "lng": b["lng"]})
		}
		return c.JSON(M{"ok": true, "live": len(out)})
	})

	/* ================= Self-order kiosk ================= */
	rt.staff("POST /kiosk/start", "manager", func(c *C) error {
		b, err := c.Body(valid.Ordered("name", valid.String().Trim().Min(1).Max(30).Default("Kiosk")))
		if err != nil {
			return err
		}
		v := c.S()["kiosk_version"]
		if v == "" {
			v = "1"
		}
		now := time.Now()
		tok, err := c.a.sess.SignDevice("kiosk", tokClaims{"kind": "kiosk", "loc": c.Slug(), "name": b["name"], "v": v, "by": c.U.ID, "iat": now.Unix(), "exp": now.Add(180 * 24 * time.Hour).Unix()})
		if err != nil {
			return err
		}
		if err := c.Audit("kiosk.start", str(b["name"])); err != nil {
			return err
		}
		return c.JSON(M{"token": tok, "loc": c.Slug()})
	})
	rt.staff("POST /kiosk/signout-all", "manager", func(c *C) error {
		v := c.S()["kiosk_version"]
		if v == "" {
			v = "1"
		}
		n, _ := strconv.ParseFloat(v, 64)
		if err := c.Tx.SetSettings(c.Ctx, map[string]string{"kiosk_version": strconv.FormatFloat(n+1, 'f', -1, 64)}); err != nil {
			return err
		}
		c.Refresh()
		if err := c.Audit("kiosk.signout_all", ""); err != nil {
			return err
		}
		return c.OK()
	})
	rt.pub("GET /api/k/menu", func(c *C) error {
		k, err := deliveryNeedKiosk(c)
		if err != nil {
			return err
		}
		s := c.S()
		var logo any
		if s["logo_version"] != "0" {
			logo = "/api/public/logo?l=" + c.Slug() + "&v=" + s["logo_version"]
		}
		items, err := c.menuWithMods("")
		if err != nil {
			return err
		}
		return c.JSON(M{"name": k["name"], "business": M{"name": s["business_name"], "accent": s["accent"], "logo": logo, "type": s["business_type"]},
			"currency": s["currency"], "taxRate": f64(s["tax_rate"]), "items": items, "payCard": proStripeEnabled() && s["kiosk_reader_id"] != "", "dineIn": s["business_type"] != "service", "message": s["kiosk_message"]})
	}, a.publicLim())
	rt.pub("POST /api/k/order", func(c *C) error {
		k, err := deliveryNeedKiosk(c)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("items", valid.Array(lineSchema).Min(1).Max(40), "name", valid.String().Trim().Min(1).Max(40), "where", valid.Enum("here", "togo").Default("togo"),
			"pay", valid.Enum("counter", "card"), "promoCode", valid.String().Trim().Max(30).Optional(), "clientKey", valid.String().Max(64).Optional()))
		if err != nil {
			return err
		}
		items, _ := b["items"].([]any)
		lines, err := c.priceLines(items, false)
		if err != nil {
			return err
		}
		var subtotal int64
		for _, l := range lines {
			subtotal += i64(l["qty"]) * i64(l["price_cents"])
		}
		var promo M
		if truthy(b["promoCode"]) && c.Has("promoDiscount") {
			p, err := c.G("promoDiscount", b["promoCode"], subtotal)
			if err != nil {
				return err
			}
			promo = asRow(p)
		}
		here := str(b["where"]) == "here"
		ful, notes := "pickup", "To go"
		if here {
			ful, notes = "dine_in", "Eat here"
		}
		made, err := c.insertOrder(newOrder{Lines: lines, Status: "sent", Source: "kiosk", CustomerName: b["name"], DiscountCents: i64(promo["cents"]), PromoCode: orNil(promo["code"]), Fulfillment: ful, ClientKey: orNil(b["clientKey"]), Notes: notes})
		if err != nil {
			return err
		}
		g, err := c.createGuest(newGuest{Kind: "order", Name: str(b["name"]), PartySize: 1, OrderID: made.ID, Source: "kiosk"})
		if err != nil {
			return err
		}
		if _, err := c.Run(`UPDATE orders SET guest_id = ? WHERE id = ?`, g["id"], made.ID); err != nil {
			return err
		}
		link := c.PublicBase() + "/b/" + str(g["token"])
		var charge any
		s := c.S()
		if str(b["pay"]) == "card" {
			if !proStripeEnabled() || s["kiosk_reader_id"] == "" {
				return bad("Card payment is not set up on this kiosk. Pay at the counter.")
			}
			if charge, err = c.proStartReaderCharge(M{"orderId": made.ID, "readerId": s["kiosk_reader_id"], "label": "Kiosk"}, nil); err != nil {
				return err
			}
		}
		o, err := c.Get(`SELECT * FROM orders WHERE id = ?`, made.ID)
		if err != nil {
			return err
		}
		if err := c.AuditAs(nil, "kiosk.order", fmt.Sprintf("#%d %v %s %s", made.Number, k["name"], dollars(i64(o["total_cents"])), str(b["pay"])), c.IP()); err != nil {
			return err
		}
		c.Notify("orders")
		c.Notify("guests")
		c.Emit("staff", "online:new", M{"number": made.Number, "kind": "kiosk"})
		svg, err := qrSVG(link, 1, "", "", false)
		if err != nil {
			return err
		}
		return c.JSON(M{"number": made.Number, "totalCents": o["total_cents"], "buzzer": link, "svg": svg, "charge": charge})
	}, a.publicLim())
	rt.pub("GET /api/k/charge/{id}", func(c *C) error {
		if _, err := deliveryNeedKiosk(c); err != nil {
			return err
		}
		id, err := c.ID()
		if err != nil {
			return err
		}
		r, err := c.proReaderChargeStatus(id)
		if err != nil {
			return err
		}
		if r == nil {
			return notFound("Not found")
		}
		return c.JSON(r)
	}, a.publicLim())
	rt.pub("POST /api/k/exit", func(c *C) error {
		k, err := deliveryNeedKiosk(c)
		if err != nil {
			return err
		}
		b, err := c.Body(valid.Ordered("pin", valid.String().Regex(`^\d{4,8}$`)))
		if err != nil {
			return err
		}
		ip := c.IP()
		if wait := c.a.lockout.Blocked(ip); wait > 0 {
			return fail(429, fmt.Sprintf("Too many wrong PINs. Try again in %ds.", wait))
		}
		u, _, err := auth.FindUserByPin(c.Ctx, c.Tx, str(b["pin"]))
		if err != nil {
			return err
		}
		if u == nil || !deliveryIsMgr(u) {
			c.a.lockout.Fail(ip)
			return fail(401, "A manager PIN is needed to leave the kiosk")
		}
		if err := c.AuditAs(u, "kiosk.exit", fmt.Sprint(k["name"]), ip); err != nil {
			return err
		}
		return c.OK()
	}, a.publicLim())
}
