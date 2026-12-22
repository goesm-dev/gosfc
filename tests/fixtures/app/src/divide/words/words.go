// Package words is what the pages of divide.test.mjs share.
package words

import "strings"

var count int

// Next counts the calls of every component of a page.
func Next() int {
	count++
	return count
}

// ForOne and ForTwo are each used by one page.
func ForOne() string { return strings.Repeat("one ", 2) + "is what page one says" }
func ForTwo() string { return strings.Join([]string{"two", "is what page two says"}, " ") }

// ForBadge is used by a component outside the root of the app.
func ForBadge(s string) string { return strings.ToUpper(s) }
