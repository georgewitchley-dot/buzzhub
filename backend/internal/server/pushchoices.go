package server

// Port of server/src/pushchoices.js: each manager or owner can turn kinds of phone alerts off for themselves
// (Security page, Notifications). push_kinds.json (the same file as server/src/push-kinds.json) lists the kinds;
// every alert's tag picks its kind: an exact tag first, then the longest tag start ending in "*", else "other".
// Kinds marked "always" (safety and security) cannot be turned off. pushToUsers (notify.go) skips managers and owners
// who turned the alert's kind off.

import (
	_ "embed"
	"encoding/json"
	"sort"
	"strings"
)

//go:embed push_kinds.json
var pushKindsJSON []byte

type pushKind struct {
	Key    string   `json:"key"`
	Label  string   `json:"label"`
	Help   string   `json:"help"`
	Always bool     `json:"always"`
	Tags   []string `json:"tags"`
}

type pushKindPrefix struct{ prefix, key string }

var (
	pushKinds      []pushKind
	pushKindByKey  = map[string]pushKind{}
	pushKindExact  = map[string]string{}
	pushKindStarts []pushKindPrefix
)

func init() {
	var f struct {
		Kinds []pushKind `json:"kinds"`
	}
	if err := json.Unmarshal(pushKindsJSON, &f); err != nil {
		panic("push_kinds.json: " + err.Error())
	}
	pushKinds = f.Kinds
	for _, k := range pushKinds {
		pushKindByKey[k.Key] = k
		for _, t := range k.Tags {
			if strings.HasSuffix(t, "*") {
				pushKindStarts = append(pushKindStarts, pushKindPrefix{strings.TrimSuffix(t, "*"), k.Key})
			} else {
				pushKindExact[t] = k.Key
			}
		}
	}
	sort.SliceStable(pushKindStarts, func(i, j int) bool { return len(pushKindStarts[i].prefix) > len(pushKindStarts[j].prefix) })
	modules = append(modules, (*App).registerPushChoices)
}

// pushKindOf is the kind of an alert from its tag ("other" when nothing matches).
func pushKindOf(tag string) string {
	if k, ok := pushKindExact[tag]; ok {
		return k
	}
	for _, p := range pushKindStarts {
		if strings.HasPrefix(tag, p.prefix) {
			return p.key
		}
	}
	return "other"
}

func pushKindAlways(key string) bool { return pushKindByKey[key].Always }

// pushChoicesFilter is the extra WHERE part pushToUsers adds for an alert with this payload (and its argument).
func pushChoicesFilter(payload map[string]any) (string, []any) {
	tag := ""
	if payload != nil {
		if t, ok := payload["tag"].(string); ok {
			tag = t
		}
	}
	kind := pushKindOf(tag)
	if pushKindAlways(kind) {
		return "", nil
	}
	return ` AND NOT (u.role IN ('manager','owner') AND EXISTS (SELECT 1 FROM push_choices_off o WHERE o.user_id = u.id AND o.kind = ?))`, []any{kind}
}

func (c *C) pushChoicesOff(uid int64) (map[string]bool, error) {
	rows, err := c.All(`SELECT kind FROM push_choices_off WHERE user_id = ?`, uid)
	if err != nil {
		return nil, err
	}
	off := map[string]bool{}
	for _, r := range rows {
		off[str(r["kind"])] = true
	}
	return off, nil
}

func (c *C) pushChoicesView(uid int64) (M, error) {
	off, err := c.pushChoicesOff(uid)
	if err != nil {
		return nil, err
	}
	kinds := []M{}
	for _, k := range pushKinds {
		kinds = append(kinds, M{"key": k.Key, "label": k.Label, "help": k.Help, "always": k.Always, "on": k.Always || !off[k.Key]})
	}
	phones, err := c.N(`SELECT COUNT(*) c FROM push_subs WHERE user_id = ?`, uid)
	if err != nil {
		return nil, err
	}
	v := M{"kinds": kinds, "phones": phones}
	if err := c.quietView(v, uid); err != nil {
		return nil, err
	}
	return v, nil
}

func (a *App) registerPushChoices(rt *router) {
	rt.staff("GET /me/push-choices", "manager", func(c *C) error {
		v, err := c.pushChoicesView(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})

	rt.staff("PUT /me/push-choices", "manager", func(c *C) error {
		body, _ := c.Raw().(map[string]any)
		// quiet hours (quiethours.go): checked first; with no "off", only quiet hours change
		nextQuiet, curQuiet, err := c.quietParse(body)
		if err != nil {
			return err
		}
		if _, hasOff := body["off"]; nextQuiet != nil && !hasOff {
			if err := c.quietSave(nextQuiet, curQuiet); err != nil {
				return err
			}
			v, err := c.pushChoicesView(c.U.ID)
			if err != nil {
				return err
			}
			return c.JSON(v)
		}
		list, ok := body["off"].([]any)
		if !ok || len(list) > 30 {
			return bad("Send the kinds to turn off")
		}
		off := []string{}
		seen := map[string]bool{}
		for _, x := range list {
			s, ok := x.(string)
			if !ok {
				return bad("Send the kinds to turn off")
			}
			if !seen[s] {
				seen[s] = true
				off = append(off, s)
			}
		}
		for _, k := range off {
			kind, ok := pushKindByKey[k]
			if !ok {
				return bad("Unknown kind of alert")
			}
			if kind.Always {
				return bad(kind.Label + " alerts are always on")
			}
		}
		if nextQuiet != nil {
			if err := c.quietSave(nextQuiet, curQuiet); err != nil {
				return err
			}
		}
		before, err := c.pushChoicesOff(c.U.ID)
		if err != nil {
			return err
		}
		if _, err := c.Run(`DELETE FROM push_choices_off WHERE user_id = ?`, c.U.ID); err != nil {
			return err
		}
		at := backNowTs()
		for _, k := range off {
			if _, err := c.Run(`INSERT INTO push_choices_off (user_id, kind, at) VALUES (?,?,?)`, c.U.ID, k, at); err != nil {
				return err
			}
		}
		changed := len(before) != len(seen)
		for k := range seen {
			if !before[k] {
				changed = true
			}
		}
		if changed {
			labels := []string{}
			for _, k := range pushKinds {
				if seen[k.Key] {
					labels = append(labels, k.Label)
				}
			}
			detail := "All alerts on"
			if len(labels) > 0 {
				detail = "Off: " + strings.Join(labels, ", ")
			}
			if err := c.Audit("push.choices", detail); err != nil {
				return err
			}
		}
		v, err := c.pushChoicesView(c.U.ID)
		if err != nil {
			return err
		}
		return c.JSON(v)
	})

	// Owners: who would get an alert of this kind (or with this tag) on their phone. Names only.
	rt.staff("GET /push-choices/preview", "owner", func(c *C) error {
		q := c.R.URL.Query()
		key := strings.Join(q["kind"], ",")
		if q.Has("tag") {
			key = pushKindOf(strings.Join(q["tag"], ","))
		}
		kind, ok := pushKindByKey[key]
		if !ok {
			return bad("Pick a kind of alert")
		}
		people, err := c.All(`SELECT id, name FROM users WHERE active = 1 AND role IN ('manager','owner')`)
		if err != nil {
			return err
		}
		sort.SliceStable(people, func(i, j int) bool { // SQLite's ORDER BY name, id (byte order)
			if ni, nj := str(people[i]["name"]), str(people[j]["name"]); ni != nj {
				return ni < nj
			}
			return i64(people[i]["id"]) < i64(people[j]["id"])
		})
		offRows, err := c.All(`SELECT user_id FROM push_choices_off WHERE kind = ?`, kind.Key)
		if err != nil {
			return err
		}
		offIDs := map[int64]bool{}
		for _, r := range offRows {
			offIDs[i64(r["user_id"])] = true
		}
		on, offNames := []string{}, []string{}
		for _, p := range people {
			if kind.Always || !offIDs[i64(p["id"])] {
				on = append(on, str(p["name"]))
			} else {
				offNames = append(offNames, str(p["name"]))
			}
		}
		return c.JSON(M{"kind": kind.Key, "label": kind.Label, "always": kind.Always, "on": on, "off": offNames})
	})
}
