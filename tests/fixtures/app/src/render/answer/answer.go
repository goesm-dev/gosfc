// Package answer exposes a name for the component that calls it.
package answer

import "github.com/goesm-dev/gosfc/vue"

// Expose makes answer a property of the component being set up.
func Expose() { vue.Expose("answer", func() string { return "42" }()) }
