package server

// Port of seedDemoData from server/src/db.js: a starter floor plan and menu for a new business.

func init() { modules = append(modules, (*App).registerSeed) }

var seedLayout = []struct {
	label string
	seats int
	zone  string
}{
	{"1", 2, "Main"}, {"2", 2, "Main"}, {"3", 4, "Main"}, {"4", 4, "Main"}, {"5", 4, "Main"}, {"6", 6, "Main"},
	{"B1", 2, "Bar"}, {"B2", 2, "Bar"}, {"B3", 2, "Bar"},
	{"P1", 4, "Patio"}, {"P2", 4, "Patio"}, {"P3", 8, "Patio"},
}

type seedItem struct {
	name, cat string
	cents     int
	color     string
}

var seedMenus = map[string][]seedItem{
	"restaurant": {
		{"Smash Burger", "Mains", 1450, "#ff6b4a"}, {"Chicken Sandwich", "Mains", 1350, "#ff6b4a"}, {"Caesar Salad", "Mains", 1100, "#3ddc97"},
		{"Fries", "Sides", 500, "#ffc845"}, {"Onion Rings", "Sides", 600, "#ffc845"}, {"Wings (8)", "Sides", 1200, "#ffc845"},
		{"Soda", "Drinks", 300, "#4cc9f0"}, {"Iced Tea", "Drinks", 350, "#4cc9f0"}, {"Craft Beer", "Drinks", 800, "#4cc9f0"},
		{"Brownie", "Dessert", 700, "#c77dff"}, {"Milkshake", "Dessert", 750, "#c77dff"},
	},
	"cafe": {
		{"Espresso", "Coffee", 325, "#b5835a"}, {"Latte", "Coffee", 525, "#b5835a"}, {"Cold Brew", "Coffee", 495, "#b5835a"},
		{"Matcha", "Tea", 575, "#3ddc97"}, {"Chai", "Tea", 525, "#3ddc97"},
		{"Croissant", "Bakery", 425, "#ffc845"}, {"Bagel", "Bakery", 375, "#ffc845"}, {"Avocado Toast", "Food", 1100, "#ff6b4a"},
	},
	"service": {
		{"Basic Service", "Services", 3500, "#7c5cff"}, {"Premium Service", "Services", 6500, "#7c5cff"},
		{"Consultation", "Services", 2500, "#4cc9f0"}, {"Add-on", "Extras", 1000, "#ffc845"}, {"Product", "Retail", 1800, "#3ddc97"},
	},
}

var seedGuestCats = map[string]bool{"Drinks": true, "Sides": true, "Coffee": true, "Tea": true, "Bakery": true}

// seedDemoData adds the demo tables and menu to the current location when it has none.
func (c *C) seedDemoData(businessType string) error {
	n, err := c.N(`SELECT COUNT(*) c FROM tables`)
	if err != nil {
		return err
	}
	if n == 0 {
		for _, t := range seedLayout {
			if _, err := c.Run(`INSERT INTO tables (label, seats, zone) VALUES (?, ?, ?)`, t.label, t.seats, t.zone); err != nil {
				return err
			}
		}
	}
	n, err = c.N(`SELECT COUNT(*) c FROM menu_items`)
	if err != nil {
		return err
	}
	if n == 0 {
		list, ok := seedMenus[businessType]
		if !ok {
			list = seedMenus["restaurant"]
		}
		for i, m := range list {
			g := 0
			if seedGuestCats[m.cat] {
				g = 1
			}
			if _, err := c.Run(`INSERT INTO menu_items (name, category, price_cents, color, sort, guest_orderable) VALUES (?, ?, ?, ?, ?, ?)`, m.name, m.cat, m.cents, m.color, i, g); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *App) registerSeed(rt *router) {
	a.G["seedDemoData"] = func(c *C, args ...any) (any, error) {
		t := ""
		if len(args) > 0 {
			t = str(args[0])
		}
		return nil, c.seedDemoData(t)
	}
}
