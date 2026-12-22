// Package ticket is the data of the board benchmark: tickets of an issue
// tracker, as an API would return them (the same as ts/board/ticket.ts).
package ticket

import (
	"slices"
	"strconv"
	"strings"
)

type Due struct {
	Date string `json:"date"`
	Time string `json:"time"`
}

type Ticket struct {
	ID       string   `json:"id"`
	Title    string   `json:"title"`
	Status   string   `json:"status"`
	Priority int      `json:"priority"`
	Progress int      `json:"progress"`
	People   []string `json:"people"`
	Labels   []string `json:"labels"`
	Parent   string   `json:"parent"`
	Due      *Due     `json:"due"`
	Created  int      `json:"created"`
	Updated  int      `json:"updated"`
}

type Person struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}

var (
	Statuses = []string{"open", "active", "review", "done"}
	labels   = []string{"設計", "backend", "画面", "docs", "調査", "release"}
	subjects = []string{"ログイン画面の文言を直す", "Export button does nothing", "請求書の PDF が文字化けする", "Update the dependencies", "検索の結果を新しい順に並べる", "Slow query on the report page"}
)

var statusLabels = map[string]string{"open": "未着手", "active": "進行中", "review": "確認待ち", "done": "完了"}

var People = map[string]Person{
	"aoi": {"葵", "teal"}, "ben": {"Ben", "navy"}, "chika": {"千佳", "plum"}, "dev": {"Dev", "olive"}, "emi": {"絵美", "coral"},
}

var peopleIDs = []string{"aoi", "ben", "chika", "dev", "emi"}

const Today = "2026-06-15"

// Make returns n tickets, the same ones each time.
func Make(n int) []Ticket {
	ts := make([]Ticket, n)
	for i := range ts {
		t := Ticket{
			ID:       "T-" + strconv.Itoa(1000+i),
			Title:    subjects[i%len(subjects)] + " #" + strconv.Itoa(i),
			Status:   Statuses[i%len(Statuses)],
			Priority: i % 3,
			Progress: i * 7 % 101,
			People:   []string{peopleIDs[i%5]},
			Labels:   []string{labels[i%6], labels[(i+2)%6]},
			Created:  1780000000 + i*60,
			Updated:  1780000000 + i*3600,
		}
		if i%2 == 0 {
			t.People = append(t.People, peopleIDs[(i+2)%5])
		}
		if i%3 != 0 {
			t.Due = &Due{Date: "2026-06-" + strconv.Itoa(10+i%20), Time: strconv.Itoa(10+i%12) + ":30"}
		}
		if i%4 == 3 {
			t.Parent = ts[i-3].ID
		}
		ts[i] = t
	}
	return ts
}

// Visible returns the tickets whose title or labels contain query, oldest
// first, or newest first when desc is set.
func Visible(ts []Ticket, query string, desc bool) []Ticket {
	q := strings.ToLower(strings.TrimSpace(query))
	var out []Ticket
	for _, t := range ts {
		if q == "" || strings.Contains(strings.ToLower(t.Title), q) || slices.Contains(t.Labels, q) {
			out = append(out, t)
		}
	}
	slices.SortStableFunc(out, func(a, b Ticket) int {
		if desc {
			return b.Updated - a.Updated
		}
		return a.Updated - b.Updated
	})
	return out
}

// Advance returns ts with the ticket id moved to its next status.
func Advance(ts []Ticket, id string) []Ticket {
	out := slices.Clone(ts)
	for i, t := range out {
		if t.ID == id {
			t.Status = Statuses[(slices.Index(Statuses, t.Status)+1)%len(Statuses)]
			out[i] = t
		}
	}
	return out
}

func StatusLabel(status string) string { return statusLabels[status] }

// Children returns how many tickets have each ticket as their parent.
func Children(ts []Ticket) map[string]int {
	n := map[string]int{}
	for _, t := range ts {
		if t.Parent != "" {
			n[t.Parent]++
		}
	}
	return n
}

// DueState tells whether d is over, near or later.
func DueState(d Due) string {
	switch {
	case d.Date < Today:
		return "over"
	case d.Date <= "2026-06-18":
		return "near"
	}
	return "later"
}

// DueText is the date without the year of today.
func DueText(d Due) string {
	m, day, _ := strings.Cut(strings.TrimPrefix(d.Date, Today[:5]), "-")
	return strings.TrimPrefix(m, "0") + "月" + strings.TrimPrefix(day, "0") + "日"
}
