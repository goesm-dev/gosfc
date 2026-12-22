// Package words is what the pages of divide.test.mjs share.
package words

import (
	"strconv"
	"strings"
)

var count int

// Next counts the calls of every component of a page.
func Next() int {
	count++
	return count
}

// ForOne and ForTwo are each used by one page.
func ForOne() string { return strings.Repeat("one ", 2) + "is what page one says" }
func ForTwo() string { return strings.Join([]string{"two", "is what page two says"}, " ") }

// Badge, Level and Late are only printed by components outside the root of
// the app: without these, no code calls their methods.
type (
	Badge string
	Level int
	Late  int
)

func (b Badge) String() string { return strings.ToUpper(string(b)) }
func (l Level) String() string { return "level " + strconv.Itoa(int(l)) }
func (l Late) String() string  { return "late " + strconv.Itoa(int(l)) }
