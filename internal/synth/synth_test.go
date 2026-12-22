package synth

import (
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"reflect"
	"strings"
	"testing"
)

const vue = "/app/src/Counter.vue"

func build(t *testing.T, src string) Output {
	t.Helper()
	// The block starts on line 10 right after `<script setup lang="go">`,
	// which is on line 9.
	return Build(Input{File: vue, Package: "counter_vue", Source: src, Line: 10, Column: 1, TagLine: 9, TagCol: 1})
}

// check type-checks the synthetic file with the standard library only and
// returns the errors, which must be reported at .vue positions.
func check(t *testing.T, out Output) []string {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "gen.go", out.Go, parser.ParseComments)
	if err != nil {
		t.Fatalf("synthetic file does not parse: %v\n%s", err, out.Go)
	}
	var errs []string
	conf := types.Config{Importer: importer.Default(), Error: func(err error) { errs = append(errs, err.Error()) }}
	conf.Check("counter_vue", fset, []*ast.File{f}, nil)
	return errs
}

func TestBindingsAndTypeCheck(t *testing.T) {
	src := `
import "strings"

total := 0
label, unit := strings.ToUpper("total"), "yen"

var (
	a, b = 1, 2
	c    int
)
const limit = 10

type pair struct{ x, y int }

func Increment() {
	if total < limit {
		total++
	}
}

func Describe(p pair) (s string) {
	return label + unit
}

_ = a + b + c
`
	out := build(t, src)
	if len(out.Diagnostics) != 0 {
		t.Fatalf("diagnostics: %v", out.Diagnostics)
	}
	var got []string
	for _, b := range out.Bindings {
		got = append(got, b.Name+":"+b.Kind)
	}
	want := []string{"total:var", "label:var", "unit:var", "a:var", "b:var", "c:var", "limit:const", "Increment:func", "Describe:func"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("bindings = %v, want %v", got, want)
	}
	if errs := check(t, out); len(errs) != 0 {
		t.Errorf("type errors: %v\n%s", errs, out.Go)
	}
}

// With Used, the lookup returns only the bindings the template uses, and the
// file still type-checks although nothing else reads the others.
func TestUsedBindings(t *testing.T) {
	src := `
total := 0
const limit = 10

func Increment() { total++ }
`
	out := Build(Input{File: vue, Package: "counter_vue", Source: src, Line: 10, Column: 1, TagLine: 9, TagCol: 1, Used: []string{"Increment"}})
	if len(out.Bindings) != 3 {
		t.Errorf("bindings = %v, want all three", out.Bindings)
	}
	if !strings.Contains(out.Go, `case "Increment":`) || strings.Contains(out.Go, `case "total":`) || strings.Contains(out.Go, `case "limit":`) {
		t.Errorf("lookup does not return only Increment:\n%s", out.Go)
	}
	if errs := check(t, out); len(errs) != 0 {
		t.Errorf("type errors: %v\n%s", errs, out.Go)
	}
}

// Errors in user code are reported at .vue positions, never at positions in
// the synthetic file.
func TestErrorsPointAtVue(t *testing.T) {
	src := "\nimport \"strings\"\n\ntotal := strings.ToUpper(1)\n\nfunc Increment() {\n\ttotal += \"x\" + 1\n}\n"
	errs := check(t, build(t, src))
	joined := strings.Join(errs, "\n")
	// Line 1 of the block is line 10 of the .vue file.
	for _, want := range []string{vue + ":13:26", vue + ":16:"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %s in:\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "gen.go") {
		t.Errorf("synthetic positions leaked:\n%s", joined)
	}
}

// A function declaration keeps its columns: "Increment=func" has the same
// length as "func Increment".
func TestFuncColumnsPreserved(t *testing.T) {
	src := "\nn := 0\n\nfunc   Add(d string) { n += d }\n"
	errs := check(t, build(t, src))
	if len(errs) != 1 || !strings.Contains(errs[0], vue+":13:24") {
		t.Errorf("errors = %v", errs)
	}
}

func TestUnsupportedDeclarations(t *testing.T) {
	out := build(t, "\nx := 1\nimport \"fmt\"\nfunc G[T any]() {}\n")
	var got []string
	for _, d := range out.Diagnostics {
		got = append(got, d.Message[:strings.Index(d.Message, " ")]+"@"+string(rune('0'+d.Line-10)))
	}
	want := []string{"imports@2", "generic@3"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("diagnostics = %v, want %v", got, want)
	}
}

// The block's types are package-level types: Props and the methods the block
// declares use them, and the template reads the results of the methods.
func TestBlockTypesAndMethods(t *testing.T) {
	out := build(t, `
import "strings"

const prefix = "#"

type Tag string

func (t Tag) Label() string { return prefix + strings.ToUpper(string(t)) }

type Props struct {
	Tags []Tag
	Kind Kind
}

type Kind int

func (k *Kind) Next() { *k++ }

func (p Props) First() Tag { return p.Tags[0] }

first := props.First().Label()
kind := props.Kind
kind.Next()
`)
	if len(out.Diagnostics) > 0 {
		t.Fatalf("%+v", out.Diagnostics)
	}
	if errs := check(t, out); len(errs) > 0 {
		t.Fatalf("%v\n%s", errs, out.Go)
	}
	if got := names(out.Bindings); !reflect.DeepEqual(got, []string{"prefix", "props", "first", "kind"}) {
		t.Errorf("bindings %v", got)
	}
	// A method sees the package's names, not the setup's.
	out = build(t, "\ntype T int\n\nn := 1\n\nfunc (T) M() int { return n }\n")
	errs := check(t, out)
	if len(errs) != 1 || !strings.Contains(errs[0], vue+":15:") || !strings.Contains(errs[0], "undefined: n") {
		t.Errorf("errors = %v", errs)
	}
}

// Recursion works because functions are declared before the setup code runs.
func TestRecursiveFunc(t *testing.T) {
	src := "\nfunc Fib(n int) int {\n\tif n < 2 {\n\t\treturn n\n\t}\n\treturn Fib(n-1) + Fib(n-2)\n}\n\nf := Fib(10)\n"
	if errs := check(t, build(t, src)); len(errs) != 0 {
		t.Errorf("errors: %v", errs)
	}
}

func TestProps(t *testing.T) {
	out := build(t, `
import "strings"

type Props struct {
	Route string
	Count int `+"`json:\"n\"`"+`
	Size, Gap int `+"`default:\"20\"`"+`
	Label string `+"`default:\"none\"`"+`
	hidden bool
	Skip string `+"`json:\"-\"`"+`
	ID int `+"`json:\"id\" js:\"ID\"`"+`
	Gone string `+"`json:\"gone\" js:\"-\"`"+`
	Note string `+"`json:\"note,omitempty\"`"+`
	Max *int
	Min string `+"`js:\"min,omitempty\" json:\"lo\"`"+`
}

upper := strings.ToUpper(props.Route)
`)
	if !out.Props {
		t.Fatal("Props not detected")
	}
	if errs := check(t, out); len(errs) > 0 {
		t.Fatalf("%v\n%s", errs, out.Go)
	}
	for _, want := range []string{"func GosfcProps() any { return Props{} }", "func GosfcSetup(props Props) func(string) any {"} {
		if !strings.Contains(out.Go, want) {
			t.Errorf("missing %q in\n%s", want, out.Go)
		}
	}
	// The template reads the props as props.Field.
	if got := names(out.Bindings); !reflect.DeepEqual(got, []string{"props", "upper"}) {
		t.Errorf("bindings %v", got)
	}
	// The bridge passes the props that change through the setter, by key.
	for _, want := range []string{"case \"gosfc:props\":\nreturn func(p Props, key string) bool {", "case \"\":\nprops = p\n", "case \"n\":\nprops.Count = p.Count\n", "default:\nreturn false\n"} {
		if !strings.Contains(out.Go, want) {
			t.Errorf("missing %q in\n%s", want, out.Go)
		}
	}
	// default tags, keyed like the props object.
	if want := map[string]string{"Size": "20", "Gap": "20", "Label": "none"}; !reflect.DeepEqual(out.PropDefaults, want) {
		t.Errorf("defaults %v, want %v", out.PropDefaults, want)
	}
	// The keys of the exported fields, which the glue declares as props.
	// A js tag names the field as goesm's JS calling ABI does.
	if want := []string{"Route", "n", "Size", "Gap", "Label", "ID", "note", "Max", "min"}; !reflect.DeepEqual(out.PropKeys, want) {
		t.Errorf("keys %v, want %v", out.PropKeys, want)
	}
	// The fields the parent may leave out: a default tag, omitempty (of the
	// tag that names the key) or a pointer.
	if want := []string{"Size", "Gap", "Label", "note", "Max", "min"}; !reflect.DeepEqual(out.PropOptional, want) {
		t.Errorf("optional %v, want %v", out.PropOptional, want)
	}

	out = build(t, "type Props int\n")
	if len(out.Diagnostics) != 1 || !strings.Contains(out.Diagnostics[0].Message, "Props must be a struct type") {
		t.Errorf("%+v", out.Diagnostics)
	}
}

// The exposed names are the string literals passed to vue.Expose.
// TestPropsOfOneKey checks that fields sharing a key, of which goesm's ABI
// sets each, share a case of the setter.
func TestPropsOfOneKey(t *testing.T) {
	out := build(t, "type Props struct {\n\tA string `json:\"x\"`\n\tB string `json:\"x\"`\n}\n\n_ = props\n")
	if errs := check(t, out); len(errs) > 0 {
		t.Fatalf("%v\n%s", errs, out.Go)
	}
	if want := "case \"x\":\nprops.A = p.A\nprops.B = p.B\n"; !strings.Contains(out.Go, want) {
		t.Errorf("missing %q in\n%s", want, out.Go)
	}
}

// TestAssigned checks which functions and imported variables are reported as
// ones the block may give another value.
func TestAssigned(t *testing.T) {
	out := build(t, `import "syscall/js"

//goesm:import "./A.vue"
var A js.Value

//goesm:import "./B.vue"
var B js.Value

n := 0
func Plain() int { return n }
func Set() { n = Plain() }
func Listed() int { return 1 }
func Middle() int { return 2 }
func Pointer() int { return 3 }
func Wrapped() int { return 4 }
func WrappedPointer() int { return 5 }
func Indexed() int { return 6 }
func Ranged() int { return 7 }
func Compared() bool { return Compared == nil }
func Passed() { use(Passed, n) }
func Swap() {
	Listed, n = Plain, 1
	n, Middle, n = 1, Plain, 2
	if n == 0 {
		B = A
	}
	p := &Pointer
	p = &(WrappedPointer)
	((Wrapped)) = Plain
	xs := []int{0}
	Indexed, xs[0] = Plain, 1
	for _, Ranged = range []func() int{Plain} {
	}
	_ = p
}
func use(f func(), n int) {}
`)
	var got []string
	for _, b := range out.Bindings {
		if b.Assigned {
			got = append(got, b.Name)
		}
	}
	if want := []string{"B", "Listed", "Middle", "Pointer", "Wrapped", "WrappedPointer", "Indexed", "Ranged"}; !reflect.DeepEqual(got, want) {
		t.Errorf("assigned = %v, want %v", got, want)
	}
}

func TestExposes(t *testing.T) {
	out := build(t, `
import v "github.com/goesm-dev/gosfc/vue"

count := v.NewRef(0)
v.Expose("count", count)
v.Expose("Reset", func() { count.Set(0) })
v.Expose("count", 1)
`)
	if want := []string{"count", "Reset"}; !reflect.DeepEqual(out.Exposes, want) {
		t.Errorf("exposes %v, want %v", out.Exposes, want)
	}
}

// The events are the string literals, and the constants set to one, passed
// to what vue.Emitter() returns, under whatever name the block imports the
// package.
func TestEmits(t *testing.T) {
	for _, tc := range []struct {
		src  string
		want []string
	}{
		{`
import "github.com/goesm-dev/gosfc/vue"

emit := vue.Emitter()

func Pick(n int) {
	emit("picked", n)
	if n > 1 {
		emit("update:modelValue", n)
	}
	emit("picked", 0)
}
`, []string{"picked", "update:modelValue"}},
		{`
import (
	"strings"

	v "github.com/goesm-dev/gosfc/vue"
)

var send = v.Emitter()
send(strings.ToLower("X"))
send(` + "`raw`" + `)
`, []string{"raw"}},
		{`
import . "github.com/goesm-dev/gosfc/vue"

e := Emitter()
e("dot")
`, []string{"dot"}},
		{`
import "github.com/goesm-dev/gosfc/vue"

const Closed = "closed"

const (
	Opened string = "opened"
	A, B = "a", "b"
	Long = "lo" + "ng"
	Last = "last"
)

emit := vue.Emitter()

func Close() {
	emit(Closed)
	emit(Opened, 1)
	emit(Last)
	vue.Emitter()("direct")
	bus.emit("another's")
	emit(B)
	emit(Long)
	emit("update:" + Last, 1)
	// Not constants, or of another package: their names are not known.
	emit("update:" + name)
	emit(bus.Name)
}
`, []string{"closed", "opened", "last", "direct", "b", "long", "update:last"}},
		// A parameter, a variable or a result hides the constant, or the
		// emitter, of its name where it is declared.
		{`
import "github.com/goesm-dev/gosfc/vue"

const (
	Param  = "param"
	Second = "second"
	Local  = "local"
	Ranged = "ranged"
	Var    = "var"
	Result = "result"
	Inner  = "inner"
	Shown  = "shown"
)

emit := vue.Emitter()

func Send(f func(Shown string) interface{}, Param, Second string) (Result string) {
	Local := Param
	var Var = Second
	const Inner = "inside"
	for _, Ranged := range []string{Local, Var} {
		emit(Ranged)
	}
	emit(Param)
	emit(Second)
	emit(Local)
	emit(Var)
	emit(Inner)
	emit(Result)
	emit(Shown, Local)
	return
}

func Call(emit func(string, ...any)) {
	emit("another function's")
	func() { emit("another function's too") }()
}

func Later() {
	go func(Shown string) { emit(Shown) }("x")
	emit(Param)
	{
		emit := println
		emit("printed")
	}
	emit("changed")
}

for _, Local := range []string{"a"} {
	emit(Local)
}

e := func() func(string, ...any) {
	e := vue.Emitter()
	e("made here")
	return e
}()
e("through a result")
`, []string{"inside", "shown", "param", "changed", "made here"}},
		// Each name of an assignment has its own value.
		{`
import "github.com/goesm-dev/gosfc/vue"

emit, log := vue.Emitter(), func(string, ...any) {}
var note, send = log, vue.Emitter()
var later func(string, ...any)

func Send() {
	emit("changed")
	log("click")
	send("sent")
	note("focus")
}

later = vue.Emitter()
later("later")

var here, there func(string, ...any)

func Swap() {
	here, there = there, here
	here("swapped")
}

there = vue.Emitter()
`, []string{"changed", "sent", "later", "swapped"}},
		// A variable that is not always an emitter.
		{`
import "github.com/goesm-dev/gosfc/vue"

emit := vue.Emitter()
send := vue.Emitter()
alias := send
done, ok := quiet()
next, ptr := vue.Emitter(), vue.Emitter()
var log, second = quiet()

second("second")
second = vue.Emitter()

for _, next = range []func(string, ...any){func(string, ...any) {}} {
	next("next")
}
replace(&ptr)
ptr("ptr")

func Param(emit func(string, ...any)) {
	emit("param")
	emit = vue.Emitter()
}

func Mute() {
	emit("changed")
	emit = func(string, ...any) {}
	emit("click")
	alias("sent")
	done("done")
	copied := emit
	copied("copied")
	twice := alias
	twice("twice")
}

done = vue.Emitter()

var ping, pong func(string, ...any)

func Swap() {
	ping, pong = pong, ping
	if ping != nil {
		ping("ping")
	}
}
`, []string{"sent", "twice"}},
		// An emitter, and no event known by name.
		{`
import "github.com/goesm-dev/gosfc/vue"

emit := vue.Emitter()

func Send(name string) { emit(name) }
`, []string{}},
		// Another package's Emitter, or none at all.
		{`
import "example.com/app/vue"

emit := vue.Emitter()
emit("other")
`, nil},
		{`x := 1`, nil},
	} {
		if got := build(t, tc.src).Emits; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("emits %q, want %q in\n%s", got, tc.want, tc.src)
		}
	}
}

func names(bs []Binding) []string {
	var out []string
	for _, b := range bs {
		out = append(out, b.Name)
	}
	return out
}

// //goesm:import declarations are moved to package level with their
// directive, where goesm reads them; they are bindings like any other.
func TestGoesmImports(t *testing.T) {
	src := `
import "syscall/js"

//goesm:import "./Badge.vue"
var Badge js.Value

//goesm:import "./format.ts" formatPrice
func formatPrice(yen int) string

label := formatPrice(120)

//goesm:import "./x.ts" y
z := 1
`
	out := build(t, src)
	if len(out.Diagnostics) != 1 || out.Diagnostics[0].Line != 21 || !strings.Contains(out.Diagnostics[0].Message, "//goesm:import must precede") {
		t.Errorf("diagnostics = %+v, want one at line 21", out.Diagnostics)
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "gen.go", out.Go, parser.ParseComments)
	if err != nil {
		t.Fatalf("synthetic file does not parse: %v\n%s", err, out.Go)
	}
	found := map[string]string{}
	for _, d := range f.Decls {
		var doc *ast.CommentGroup
		var name string
		switch d := d.(type) {
		case *ast.FuncDecl:
			if d.Body != nil {
				continue
			}
			doc, name = d.Doc, d.Name.Name
		case *ast.GenDecl:
			if d.Tok != token.VAR {
				continue
			}
			doc, name = d.Doc, d.Specs[0].(*ast.ValueSpec).Names[0].Name
		default:
			continue
		}
		if doc == nil {
			continue
		}
		for _, c := range doc.List {
			if strings.HasPrefix(c.Text, "//goesm:") {
				found[name] = c.Text
				found[name+"@"] = fset.Position(c.Pos()).String()
				found[name+"#"] = fset.Position(d.Pos()).String()
			}
		}
	}
	want := map[string]string{
		"Badge":        `//goesm:import "./Badge.vue"`,
		"Badge@":       vue + ":13:1",
		"Badge#":       vue + ":14:1",
		"formatPrice":  `//goesm:import "./format.ts" formatPrice`,
		"formatPrice@": vue + ":16:1",
		"formatPrice#": vue + ":17:1",
	}
	if !reflect.DeepEqual(found, want) {
		t.Errorf("package-level imports = %v, want %v\n%s", found, want, out.Go)
	}
	var names []string
	for _, b := range out.Bindings {
		names = append(names, b.Name+":"+b.Kind)
	}
	if got := strings.Join(names, " "); got != "Badge:import formatPrice:func label:var" {
		t.Errorf("bindings = %s", got)
	}
}

// TestGoesmImportMisplaced checks that a //goesm:import with no declaration
// after it, or a second one before the same declaration, is reported
// rather than dropped.
func TestGoesmImportMisplaced(t *testing.T) {
	src := `
//goesm:import "./a.ts" a
//goesm:import "./b.ts" b
func b() int

//goesm:import "./c.ts" c
// a comment
`
	out := build(t, src)
	var got []string
	for _, d := range out.Diagnostics {
		got = append(got, fmt.Sprintf("%d: %s", d.Line, d.Message))
	}
	want := []string{
		"12: only one //goesm:import may precede a declaration",
		"15: //goesm:import must precede a function without a body or a var declaration",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("diagnostics = %q, want %q", got, want)
	}
}

// TestGoesmImportPositions checks that a directive and an indented declaration
// with a comment between them (holding a blank line) keep their own .vue lines and columns, and
// that a blank line after a directive is reported.
func TestGoesmImportPositions(t *testing.T) {
	src := `
import "syscall/js"

//goesm:import "./a.ts" a
/* a is the a export.

   It is a value. */
    var A js.Value

//goesm:import "./b.ts" b

var B js.Value
`
	out := build(t, src)
	if len(out.Diagnostics) != 1 || out.Diagnostics[0].Line != 19 || !strings.Contains(out.Diagnostics[0].Message, "without a blank line") {
		t.Errorf("diagnostics = %+v, want one about the blank line at line 19", out.Diagnostics)
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "gen.go", out.Go, parser.ParseComments)
	if err != nil {
		t.Fatalf("synthetic file does not parse: %v\n%s", err, out.Go)
	}
	for _, d := range f.Decls {
		g, ok := d.(*ast.GenDecl)
		if !ok || g.Tok != token.VAR || g.Specs[0].(*ast.ValueSpec).Names[0].Name != "A" {
			continue
		}
		var texts []string
		for _, c := range g.Doc.List {
			if !strings.HasPrefix(c.Text, "//line ") {
				texts = append(texts, fset.Position(c.Pos()).String()+" "+c.Text)
			}
		}
		want := []string{vue + `:13:1 //goesm:import "./a.ts" a`, vue + ":14:1 /* a is the a export.\n\n   It is a value. */"}
		if !reflect.DeepEqual(texts, want) {
			t.Errorf("doc of A = %q, want %q", texts, want)
		}
		if got := fset.Position(g.Pos()).String(); got != vue+":17:5" {
			t.Errorf("declaration at %s, want %s:17:5", got, vue)
		}
		return
	}
	t.Errorf("no var A in\n%s", out.Go)
}

func TestJSImports(t *testing.T) {
	src := `
import Card "./Card.vue"
import (
	"strings"
	Layout "../layouts/Base.astro"
	_ "@fontsource/inter"
)
import Image "astro:assets"

title := strings.ToUpper("x")
`
	out := Build(Input{File: "/app/src/pages/index.astro", Package: "index_astro", Source: src, Line: 2, Column: 1, TagLine: 1, TagCol: 1, Block: "the Go frontmatter", JSImports: true})
	if len(out.Diagnostics) > 0 {
		t.Fatalf("diagnostics: %v", out.Diagnostics)
	}
	want := []JSImport{{"Card", "./Card.vue"}, {"Layout", "../layouts/Base.astro"}, {"_", "@fontsource/inter"}, {"Image", "astro:assets"}}
	if !reflect.DeepEqual(out.JSImports, want) {
		t.Errorf("JSImports = %v, want %v", out.JSImports, want)
	}
	if errs := check(t, out); len(errs) > 0 {
		t.Errorf("type errors: %v\n%s", errs, out.Go)
	}
	if want := []Binding{{Name: "title", Kind: "var", Line: 11, Column: 1}}; !reflect.DeepEqual(out.Bindings, want) {
		t.Errorf("Bindings = %+v, want %+v", out.Bindings, want)
	}
	if strings.Contains(out.Go, `Card.vue"`) || strings.Contains(out.Go, `"astro:assets"`) {
		t.Errorf("JavaScript imports left in the Go file:\n%s", out.Go)
	}
}

func TestJSImportErrors(t *testing.T) {
	src := "import \"./Card.vue\"\nimport . \"./x.js\"\n"
	out := Build(Input{File: "/app/src/pages/index.astro", Package: "index_astro", Source: src, Line: 2, Column: 1, TagLine: 1, TagCol: 1, JSImports: true})
	var got []string
	for _, d := range out.Diagnostics {
		got = append(got, fmt.Sprintf("%d:%d: %s", d.Line, d.Column, d.Message))
	}
	want := []string{
		`2:8: the import of JavaScript module "./Card.vue" needs a name: import Name "./Card.vue"`,
		`3:8: the import of JavaScript module "./x.js" needs a name: import Name "./x.js"`,
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("diagnostics = %q, want %q", got, want)
	}
	// Without JSImports (a .vue block), such an import is left to Go, which rejects it.
	if out := build(t, `import Card "./Card.vue"`); len(out.JSImports) > 0 || !strings.Contains(out.Go, "./Card.vue") {
		t.Errorf("a .vue block took a JavaScript import: %+v", out)
	}
}

// A Go frontmatter reads Astro's global as Astro, which the setup function
// takes after the props, and declares the page's exports by Go names.
func TestAstroFrontmatter(t *testing.T) {
	src := `
import "github.com/goesm-dev/gosfc/astro"

const Prerender = false

const (
	Partial = true
	other   = 1
)

type Props struct{ Title string }

func GetStaticPaths() []astro.StaticPath { return nil }

slug := Astro.Param("slug")
`
	astroIn := func(src string) Output {
		return Build(Input{File: "/app/src/pages/[slug].astro", Package: "slug_astro", Source: src, Line: 2, Column: 1, TagLine: 1, TagCol: 1, Block: "the Go frontmatter", JSImports: true, Astro: true})
	}
	out := astroIn(src)
	if len(out.Diagnostics) > 0 {
		t.Fatalf("%+v", out.Diagnostics)
	}
	if !out.UsesAstro {
		t.Error("UsesAstro is false")
	}
	want := []AstroExport{{Name: "prerender", Value: "false"}, {Name: "partial", Value: "true"}, {Name: "getStaticPaths", Func: "GetStaticPaths"}}
	if !reflect.DeepEqual(out.AstroExports, want) {
		t.Errorf("exports %+v, want %+v", out.AstroExports, want)
	}
	for _, w := range []string{
		`import gosfcastro "github.com/goesm-dev/gosfc/astro"`,
		"func GosfcSetup(props Props, gosfcAstro gosfcjs.Value) func(string) any {\nAstro := gosfcastro.Context{Value: gosfcAstro}",
	} {
		if !strings.Contains(out.Go, w) {
			t.Errorf("missing %q in\n%s", w, out.Go)
		}
	}
	// GetStaticPaths is a function of the package, not of the setup.
	if i, j := strings.Index(out.Go, "func GetStaticPaths()"), strings.Index(out.Go, "func GosfcSetup("); i < 0 || i > j {
		t.Errorf("GetStaticPaths is not declared at package level:\n%s", out.Go)
	}
	if got := names(out.Bindings); !reflect.DeepEqual(got, []string{"Prerender", "Partial", "other", "props", "slug"}) {
		t.Errorf("bindings %v", got)
	}

	// Without Astro, the setup takes no Astro; a .vue block exports nothing.
	out = astroIn("\nn := 1\n")
	if out.UsesAstro || strings.Contains(out.Go, "gosfcastro") {
		t.Errorf("Astro without a use:\n%s", out.Go)
	}
	if out = build(t, "\nfunc GetStaticPaths() int { return 1 }\n\nconst Prerender = true\n"); len(out.AstroExports) > 0 {
		t.Errorf("exports of a .vue block: %+v", out.AstroExports)
	}

	// Astro reads prerender as a literal.
	out = astroIn("\nconst Prerender = 1 == 1\n")
	if len(out.Diagnostics) != 1 || !strings.Contains(out.Diagnostics[0].Message, "const Prerender = true (or false)") {
		t.Errorf("%+v", out.Diagnostics)
	}
}
