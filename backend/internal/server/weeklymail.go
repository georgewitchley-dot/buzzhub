package server

// Port of weeklymail.js (round 61): the weekly report by email with its spreadsheet (migrations/0084).
// Settings weekly_report_emails (up to 5 addresses) and weekly_report_mail ('0' / '1'), owners change them.
// Job "weekly report email" (every 15 minutes): Monday from 7:00, up to Wednesday when the server was off, last week's
// report (ownerWeeklyReport) goes to each address once per week, the text plus weekly-report-<from>.csv attached, kind
// "weekly-report". weekly_report_mails keeps one row per week and address; a failed send is tried again next run, at most
// 3 times. GET /weekly-report/email, POST /weekly-report/email/send-now {week?}, POST /weekly-report/email/check {asOf?}
// (all owners).

import (
	"fmt"
	"strings"
	"time"

	"github.com/georgewitchley-dot/buzzhub/backend/internal/store"
	"github.com/georgewitchley-dot/buzzhub/backend/internal/valid"
)

func init() { modules = append(modules, (*App).registerWeeklyMail) }

const (
	weeklymailMaxTries   = 3
	weeklymailSendFailed = "The email could not be sent."
)

// weeklymailEmailsOK is the settings check: up to 5 addresses separated by commas.
func weeklymailEmailsOK(v string) bool {
	if v == "" {
		return true
	}
	xs := strings.Split(v, ",")
	if len(xs) > 5 {
		return false
	}
	for _, e := range xs {
		if !looseEmail.MatchString(strings.TrimSpace(e)) {
			return false
		}
	}
	return true
}

// weeklymailWeek: Monday of the week before the week of day (the week the report covers).
func weeklymailWeek(day string) string { return addDays(day, -((dow(day)+6)%7)-7) }

func (c *C) weeklymailOn() bool { return c.S()["weekly_report_mail"] == "1" }

// weeklymailEmails is weeklyEmails(): the addresses, as typed, each once.
func (c *C) weeklymailEmails() []string {
	out := []string{}
	seen := map[string]bool{}
	for _, x := range strings.Split(c.S()["weekly_report_emails"], ",") {
		x = strings.TrimSpace(x)
		if x == "" || seen[strings.ToLower(x)] {
			continue
		}
		seen[strings.ToLower(x)] = true
		out = append(out, x)
	}
	return out
}

func weeklymailMoney(v any) string { return fmt.Sprintf("%.2f", float64(roundJS(f64(v)))/100) }

// weeklymailCSV is weeklyCsv(): the numbers for the week and the week before, then the top sellers.
func weeklymailCSV(r M) string {
	n, _ := r["now"].(M)
	p, _ := r["prev"].(M)
	pct := func(v any) string {
		if v == nil {
			return ""
		}
		return fmtJSNum(f64(v))
	}
	rating := func(x M) string {
		if rt, ok := x["rating"].(store.Row); ok && truthy(rt["n"]) {
			return fmtJSNum(f64(rt["r"]))
		}
		return ""
	}
	from := str(r["from"])
	rows := [][]any{{"Measure", "This week", "Week before"},
		{"Week", from + " to " + str(r["to"]), addDays(from, -7) + " to " + addDays(from, -1)},
		{"Sales", weeklymailMoney(n["salesCents"]), weeklymailMoney(p["salesCents"])}, {"Orders", fmtJSNum(f64(n["orders"])), fmtJSNum(f64(p["orders"]))},
		{"Average ticket", weeklymailMoney(n["avgCents"]), weeklymailMoney(p["avgCents"])},
		{"Tips", weeklymailMoney(n["tipsCents"]), weeklymailMoney(p["tipsCents"])}, {"Labor", weeklymailMoney(n["laborCents"]), weeklymailMoney(p["laborCents"])},
		{"Labor % of sales", pct(n["laborPct"]), pct(p["laborPct"])}, {"Food cost %", pct(n["foodCostPct"]), pct(p["foodCostPct"])},
		{"Waste", weeklymailMoney(n["wasteCents"]), weeklymailMoney(p["wasteCents"])}, {"Best day", str(n["bestDay"]), str(p["bestDay"])},
		{"Guest rating", rating(n), rating(p)}}
	if top, _ := n["top"].([]store.Row); len(top) > 0 {
		rows = append(rows, []any{}, []any{"Top seller", "Sold", "Sales"})
		for _, t := range top {
			rows = append(rows, []any{t["name"], fmtJSNum(f64(t["q"])), weeklymailMoney(t["c"])})
		}
	}
	out := make([]string, len(rows))
	for i, row := range rows {
		cells := make([]string, len(row))
		for j, v := range row {
			cells[j] = backCSVCell(v)
		}
		out[i] = strings.Join(cells, ",")
	}
	return strings.Join(out, "\n")
}

type weeklymailReport struct {
	r         M
	text, csv string
}

func (c *C) weeklymailReport(week string) (weeklymailReport, error) {
	r, err := c.ownerWeeklyReport(week)
	if err != nil {
		return weeklymailReport{}, err
	}
	return weeklymailReport{r: r, text: ownerReportText(r) + "\n\nThe full report is attached as a spreadsheet.", csv: weeklymailCSV(r)}, nil
}

func (c *C) weeklymailRow(week, to string) (store.Row, error) {
	return c.One(`SELECT * FROM weekly_report_mails WHERE week_from = ? AND to_addr = ?`, week, to)
}

// weeklymailSendTo is sendTo(): emails the report to one address and records it (auto: the weekly job).
func (c *C) weeklymailSendTo(x weeklymailReport, to string, auto bool) (M, error) {
	s := c.S()
	from := str(x.r["from"])
	ok, sendErr := emailGuest(to, emailMsg{Kind: "weekly-report", Slug: c.Slug(), BusinessName: s["business_name"], Subject: fmt.Sprintf("Weekly report, %s to %s", from, str(x.r["to"])),
		Message: x.text, Accent: s["accent"], Button: "Open the command center", Link: c.a.cfg.PublicURL,
		Attachments: []emailAttachment{{Filename: "weekly-report-" + from + ".csv", ContentType: "text/csv", Content: []byte(x.csv)}}})
	status, errV := "sent", any(nil)
	if sendErr != nil || !ok {
		status, errV = "failed", weeklymailSendFailed
	}
	autoN, by := int64(0), any(nil)
	if auto {
		autoN = 1
	} else if c.U != nil {
		by = c.U.ID
	}
	if _, err := c.Run(`INSERT INTO weekly_report_mails (week_from, to_addr, status, attempts, auto, by_id, error, at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT (week_from, to_addr) DO UPDATE SET status = excluded.status, attempts = weekly_report_mails.attempts + 1, auto = excluded.auto, by_id = excluded.by_id,
    error = excluded.error, at = excluded.at`, from, to, status, autoN, by, errV, time.Now().UTC().Format("2006-01-02 15:04:05")); err != nil {
		return nil, err
	}
	row, err := c.weeklymailRow(from, to)
	if err != nil {
		return nil, err
	}
	return M{"to": to, "status": status, "attempts": i64(row["attempts"]), "error": errV}, nil
}

// weeklymailDue: addresses still due for the week (not sent, tried fewer than 3 times).
func (c *C) weeklymailDue(week string) ([]string, error) {
	out := []string{}
	for _, to := range c.weeklymailEmails() {
		r, err := c.weeklymailRow(week, to)
		if err != nil {
			return nil, err
		}
		if r == nil || (str(r["status"]) != "sent" && i64(r["attempts"]) < weeklymailMaxTries) {
			out = append(out, to)
		}
	}
	return out, nil
}

// weeklymailSweep is weeklyMailSweep(): Monday (up to Wednesday), last week's report to each address still due.
func (c *C) weeklymailSweep(day string) ([]M, error) {
	out := []M{}
	if !c.weeklymailOn() || !emailEnabled() {
		return out, nil
	}
	if d := dow(day); d < 1 || d > 3 {
		return out, nil
	}
	week := weeklymailWeek(day)
	due, err := c.weeklymailDue(week)
	if err != nil || len(due) == 0 {
		return out, err
	}
	x, err := c.weeklymailReport(week)
	if err != nil {
		return nil, err
	}
	from, to := str(x.r["from"]), str(x.r["to"])
	for _, addr := range due {
		res, err := c.weeklymailSendTo(x, addr, true)
		if err != nil {
			return nil, err
		}
		detail := fmt.Sprintf("Weekly report for %s to %s emailed to %s", from, to, addr)
		if res["status"] != "sent" {
			detail = fmt.Sprintf("Weekly report for %s to %s could not be sent to %s (try %d of %d)", from, to, addr, i64(res["attempts"]), weeklymailMaxTries)
		}
		if err := c.AuditAs(nil, "report.weekly_email", detail, ""); err != nil {
			return nil, err
		}
		res["weekFrom"] = from
		out = append(out, res)
	}
	return out, nil
}

func (a *App) registerWeeklyMail(rt *router) {
	rt.staff("GET /weekly-report/email", "owner", func(c *C) error {
		today := c.ownerToday()
		week := weeklymailWeek(today)
		on, emails := c.weeklymailOn(), c.weeklymailEmails()
		rows, err := c.All(`SELECT m.*, u.name by_name FROM weekly_report_mails m LEFT JOIN users u ON u.id = m.by_id ORDER BY m.week_from DESC, m.id DESC LIMIT 20`)
		if err != nil {
			return err
		}
		sends := []M{}
		for _, r := range rows {
			sends = append(sends, M{"weekFrom": r["week_from"], "weekTo": addDays(str(r["week_from"]), 6), "to": r["to_addr"], "status": r["status"], "attempts": i64(r["attempts"]),
				"auto": i64(r["auto"]) == 1, "by": r["by_name"], "error": r["error"], "at": r["at"]})
		}
		var nextOn any
		if on && len(emails) > 0 {
			d := dow(today)
			due, err := c.weeklymailDue(week)
			if err != nil {
				return err
			}
			if d >= 1 && d <= 3 && len(due) > 0 {
				nextOn = today
			} else {
				n := (8 - d) % 7
				if n == 0 {
					n = 7
				}
				nextOn = addDays(today, n)
			}
		}
		text := "Emailed every Monday from 7:00 to " + strings.Join(emails, ", ") + ", with a spreadsheet attached."
		if !on {
			text = "Off. Turn it on to email the weekly report every Monday."
		} else if len(emails) == 0 {
			text = "On, but there is no email address to send it to yet."
		}
		return c.JSON(M{"on": on, "emails": emails, "emailEnabled": emailEnabled(), "week": M{"from": week, "to": addDays(week, 6)}, "nextOn": nextOn, "sends": sends, "text": text})
	})
	sendBody := valid.Object(map[string]valid.Schema{"week": valid.String().RegexMsg(`^\d{4}-\d{2}-\d{2}$`, "Pick the week as YYYY-MM-DD").Optional()})
	rt.staff("POST /weekly-report/email/send-now", "owner", func(c *C) error {
		b, err := c.Body(sendBody)
		if err != nil {
			return err
		}
		emails := c.weeklymailEmails()
		if len(emails) == 0 {
			return conflict("Add an email address for the weekly report first.")
		}
		if !emailEnabled() {
			return fail(503, "Email is not set up. Add SMTP settings in Railway.")
		}
		week := str(b["week"])
		if week == "" {
			week = weeklymailWeek(c.ownerToday())
		}
		x, err := c.weeklymailReport(week)
		if err != nil {
			return err
		}
		results := []M{}
		sent := 0
		for _, to := range emails {
			res, err := c.weeklymailSendTo(x, to, false)
			if err != nil {
				return err
			}
			if res["status"] == "sent" {
				sent++
			}
			results = append(results, res)
		}
		from, to := str(x.r["from"]), str(x.r["to"])
		if err := c.Audit("report.weekly_email", fmt.Sprintf("Weekly report for %s to %s emailed to %d of %d", from, to, sent, len(emails))); err != nil {
			return err
		}
		if sent == 0 {
			return &committedError{HTTPError{Status: 502, Msg: "The email could not be sent. It is listed in Sent emails, where you can try again."}}
		}
		return c.JSON(M{"ok": sent == len(emails), "week": M{"from": from, "to": to}, "sent": sent, "failed": len(emails) - sent, "results": results})
	})
	checkBody := valid.Object(map[string]valid.Schema{"asOf": valid.String().RegexMsg(`^\d{4}-\d{2}-\d{2}$`, "Pick a day as YYYY-MM-DD").Optional()})
	rt.staff("POST /weekly-report/email/check", "owner", func(c *C) error {
		b, err := c.Body(checkBody)
		if err != nil {
			return err
		}
		today := c.ownerToday()
		asOf := str(b["asOf"])
		if asOf != "" && asOf > today {
			return bad("Pick today or a day before it")
		}
		if asOf == "" {
			asOf = today
		}
		sent, err := c.weeklymailSweep(asOf)
		if err != nil {
			return err
		}
		return c.JSON(M{"on": c.weeklymailOn(), "emails": c.weeklymailEmails(), "emailEnabled": emailEnabled(), "sent": sent})
	})
	a.every("weekly report email", 15*time.Minute, func(c *C) error {
		d := c.ownerToday()
		if dow(d) == 1 && c.ownerHM() < "07:00" {
			return nil
		}
		_, err := c.weeklymailSweep(d)
		return err
	})
}
