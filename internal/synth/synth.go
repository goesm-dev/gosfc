// Package synth builds the synthetic Go file for a <script setup lang="go">
// block.
//
// A setup block is not a Go source file: like Vue's <script setup>, its top
// level holds statements (`total := cart.Total(items)`) that run once per
// component instance. synth turns the block into an ordinary Go file that the
// Go toolchain (through goesm) parses and type-checks:
//
//	//line Summary.vue:7:1
//	package summary_vue
//
//	//line Summary.vue:8:1
//	import cart "example.com/app/src/features/cart/pkg"
//
//	//line Summary.vue:7:1
//	func GosfcSetup() func(string) any {
//	//line Summary.vue:10:1
//	items := []cart.Item{...}
//	...
//	//line Summary.vue:7:1
//	return func(name string) any { switch name { case "total": return total ... } }
//	}
//
// A block may declare the component's props as `type Props struct {...}`.
// That type is declared at package level, the setup function takes it as
// `props`, and a second function returns its zero value so the bridge can
// see the fields (as goesm's JS calling ABI converts it, a plain object):
//
//	type Props struct{ Route string }
//	func GosfcSetup(props Props) func(string) any { ... }
//	func GosfcProps() any { return Props{} }
//
// Constant and type declarations, and method declarations, are declared at
// package level (so that Props and methods can use the block's types). In
// the setup function, a variable for every function declaration comes first
// (so functions may call each other and recurse), then the remaining code in
// its original order: the block runs top to bottom like the body of Vue's
// setup().
//
// Every piece of user text is copied verbatim behind a //line directive, so
// go/parser, go/types, goesm diagnostics and goesm source maps all report
// positions in the .vue file. The generated file's own positions are never
// shown to the user.
//
// synth does not parse Go. It splits the block into top-level items with the
// standard go/scanner (tracking only bracket depth and the automatic
// semicolons the scanner inserts) and looks at the first tokens of each item to
// classify it and to read the names it declares. Everything else, including
// all syntax and type errors, is left to the Go toolchain. Only the events a
// block emits are read from the synthetic file, with go/types (emits).
package synth

import (
	"errors"
	"fmt"
	"go/ast"
	"go/constant"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// SetupFunc is the exported function of the synthetic package. It runs the
// block once and returns a lookup function from binding name to the binding's
// current value, which goesm's JS calling ABI converts for JavaScript by its
// dynamic type.
const SetupFunc = "GosfcSetup"

// PropsFunc returns the zero value of the block's Props type, when the block
// declares one.
const PropsFunc = "GosfcProps"

// SetPropsBinding is the name under which the lookup function returns the
// function that changes the props of the instance: called with a Props value
// and the key of a field (see Output.PropKeys), it sets that field and reports
// whether it knows it; with the key "" it replaces the props as a whole. It is
// not a Go identifier, so it cannot collide with a binding.
const SetPropsBinding = "gosfc:props"

// PropsType is the name of the type that declares a component's props.
const PropsType = "Props"

// VuePackage is the import path of gosfc's vue package, whose Emitter
// returns the function that emits the component's events.
const VuePackage = "github.com/goesm-dev/gosfc/vue"

// Input describes one <script setup lang="go"> block.
type Input struct {
	File    string `json:"file"`    // absolute path of the .vue or .astro file
	Package string `json:"package"` // Go package name for the synthetic file
	Source  string `json:"source"`  // block content
	Line    int    `json:"line"`    // 1-based position of Source[0] in File
	Column  int    `json:"column"`
	TagLine int    `json:"tagLine"` // position of the <script setup lang="go"> tag,
	TagCol  int    `json:"tagColumn"`
	// Block is how the block is written, for messages. It defaults to
	// `<script setup lang="go">`.
	Block string `json:"block"`
	// JSImports allows imports of JavaScript modules (see IsJSImport), as in
	// the Go frontmatter of an .astro file. They are left out of the Go file
	// and reported in Output.JSImports.
	JSImports bool `json:"jsImports"`
	// Astro marks the Go frontmatter of an .astro file. The block may read
	// Astro's global as Astro (an astro.Context of the package AstroPackage),
	// which the setup function then takes as its last parameter, and it
	// declares the page's exports by their Go names (see AstroExport).
	Astro bool `json:"astro"`
	// Used, when not nil, are the names the template may reference. The
	// lookup function returns only those bindings, so that the code that only
	// the others reach can be dropped; nil returns every binding.
	Used []string `json:"used"`
}

// AstroPackage is the import path of gosfc's astro package, whose Context
// is the type of Astro in a Go frontmatter.
const AstroPackage = "github.com/goesm-dev/gosfc/astro"

// AstroExport is an export of an .astro page that its Go frontmatter
// declares: `func GetStaticPaths` (declared at package level, exported by
// the package as Func) is the export getStaticPaths, and `const Prerender =
// true` or `const Partial = false` the export prerender or partial with that
// literal Value.
type AstroExport struct {
	Name  string `json:"name"`
	Func  string `json:"func,omitempty"`
	Value string `json:"value,omitempty"`
}

// astroFuncs and astroConsts are the Go names of the exports of a page.
var (
	astroFuncs  = map[string]string{"GetStaticPaths": "getStaticPaths"}
	astroConsts = map[string]string{"Prerender": "prerender", "Partial": "partial"}
)

// JSImport is `import Name "path"` of a JavaScript module: a default import,
// or a side-effect import when Name is "_".
type JSImport struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// Binding is a top-level name of the block exposed to the template.
type Binding struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"` // "var", "const", "func" or "import" (a //goesm:import variable)
	Line   int    `json:"line"` // where the name is declared
	Column int    `json:"column"`
	// Assigned is true when the block may give a "func" or an "import"
	// another value after its declaration.
	Assigned bool `json:"assigned,omitempty"`
}

// Diagnostic is a gosfc-level error at a .vue position. Go syntax and type
// errors are not reported here; they come from the Go toolchain.
type Diagnostic struct {
	Line    int    `json:"line"`
	Column  int    `json:"column"`
	Message string `json:"message"`
}

// Output is the synthetic Go file and what the template may reference.
type Output struct {
	Go          string       `json:"go"`
	Bindings    []Binding    `json:"bindings"`
	Diagnostics []Diagnostic `json:"diagnostics"`
	// Props is true when the block declares `type Props struct {...}`.
	Props bool `json:"props"`
	// PropDefaults are the `default:"..."` tags of the Props fields, keyed
	// like the props object (see PropKeys).
	PropDefaults map[string]string `json:"propDefaults,omitempty"`
	// PropKeys are the keys of the props object of the exported fields of
	// Props, in source order, as goesm's JS calling ABI names them: the js
	// tag, or else the json tag name, or else the field name.
	PropKeys []string `json:"propKeys,omitempty"`
	// PropOptional are the keys of the Props fields that the parent may
	// leave out by their declaration: a field with a default tag, with the
	// omitempty option in its js or json tag, or of a pointer type. (The
	// Vue language plugin also takes a field whose type has nil or is a
	// bool as optional, by the types goesm gives the fields.)
	PropOptional []string `json:"propOptional,omitempty"`
	// Emits are the events the block emits: the constant strings (literals,
	// constants of the block and expressions of these) passed as the first
	// argument to what vue.Emitter() returns, in source order and once each.
	// It is empty rather than nil for a block that calls vue.Emitter() and
	// names no event this way.
	Emits []string `json:"emits"`
	// Exposes are the names the block exposes: the string literals passed
	// as the first argument to vue.Expose, in source order and once each.
	Exposes []string `json:"exposes,omitempty"`
	// JSImports are the imports of JavaScript modules, in source order.
	JSImports []JSImport `json:"jsImports"`
	// UsesAstro is true when a Go frontmatter reads Astro: the setup
	// function takes Astro's global after the props.
	UsesAstro bool `json:"usesAstro,omitempty"`
	// AstroExports are the exports a Go frontmatter declares.
	AstroExports []AstroExport `json:"astroExports,omitempty"`
}

// IsJSImport reports whether an import path names a JavaScript module rather
// than a Go package: a relative or absolute path ("./Card.vue"), a scoped npm
// package ("@scope/pkg"), or a specifier with a scheme ("astro:assets"). None
// of them is a valid Go import path.
func IsJSImport(path string) bool {
	return strings.HasPrefix(path, "./") || strings.HasPrefix(path, "../") || strings.HasPrefix(path, "/") ||
		strings.HasPrefix(path, "@") || strings.Contains(path, ":")
}

type tok struct {
	off int // byte offset in the block
	end int
	tok token.Token
	lit string
}

type item struct {
	toks []tok
}

func (it item) start() int { return it.toks[0].off }
func (it item) end() int   { return it.toks[len(it.toks)-1].end }

// Build builds the synthetic file.
func Build(in Input) Output {
	var out Output
	block := in.Block
	if block == "" {
		block = `<script setup lang="go">`
	}
	fset := token.NewFileSet()
	src := []byte(in.Source)
	file := fset.AddFile(in.File, -1, len(src))

	// pos converts a block offset into a .vue line and column.
	pos := func(off int) (int, int) {
		p := file.Position(file.Pos(off))
		line := in.Line + p.Line - 1
		col := p.Column
		if p.Line == 1 {
			col = in.Column + p.Column - 1
		}
		return line, col
	}
	diag := func(off int, format string, args ...any) {
		l, c := pos(off)
		out.Diagnostics = append(out.Diagnostics, Diagnostic{Line: l, Column: c, Message: fmt.Sprintf(format, args...)})
	}

	// Scan errors are not reported here: the same text reaches go/parser,
	// which reports them at the same position.
	var s scanner.Scanner
	s.Init(file, src, func(token.Position, string) {}, scanner.ScanComments)
	var items []item
	var cur []tok
	// directives holds the //goesm:import comment preceding an item, by
	// the item's index.
	directives := map[int]tok{}
	depth := 0
	for {
		p, t, lit := s.Scan()
		if t == token.EOF {
			break
		}
		off := file.Offset(p)
		if t == token.COMMENT {
			if depth == 0 && len(cur) == 0 && isJSImport(lit) {
				if _, dup := directives[len(items)]; dup {
					diag(off, "only one //goesm:import may precede a declaration")
					continue
				}
				directives[len(items)] = tok{off: off, end: off + len(lit), tok: t, lit: lit}
			}
			continue
		}
		end := off + len(t.String())
		if lit != "" {
			end = off + len(lit)
		}
		if t == token.SEMICOLON && lit == "\n" {
			end = off // automatic semicolon: no text
		}
		switch t {
		case token.LPAREN, token.LBRACK, token.LBRACE:
			depth++
		case token.RPAREN, token.RBRACK, token.RBRACE:
			depth--
		}
		if t == token.SEMICOLON && depth == 0 {
			if len(cur) > 0 {
				items = append(items, item{cur})
				cur = nil
			}
			continue
		}
		cur = append(cur, tok{off: off, end: end, tok: t, lit: lit})
	}
	if len(cur) > 0 {
		items = append(items, item{cur})
	}
	if d, ok := directives[len(items)]; ok {
		// Nothing follows the directive.
		diag(d.off, "//goesm:import must precede a function without a body or a var declaration")
	}

	directive := func(b *strings.Builder, line, col int) {
		fmt.Fprintf(b, "\n//line %s:%d:%d\n", in.File, line, col)
	}
	tag := func(b *strings.Builder) { directive(b, in.TagLine, in.TagCol) }

	var header, propsDecl, imported, exported, decls, hoisted, body strings.Builder
	tag(&header)
	fmt.Fprintf(&header, "package %s\n", in.Package)
	if in.Astro && usesAstro(items) {
		out.UsesAstro = true
		fmt.Fprintf(&header, "import gosfcjs %q\nimport gosfcastro %q\n", "syscall/js", AstroPackage)
	}

	seen := map[string]bool{}
	bind := func(name tok, kind string) {
		if name.lit == "_" || seen[name.lit] {
			return
		}
		seen[name.lit] = true
		l, c := pos(name.off)
		out.Bindings = append(out.Bindings, Binding{Name: name.lit, Kind: kind, Line: l, Column: c})
	}
	text := func(from, to int) string { return in.Source[from:to] }

	importsDone := false
	var props propsFields
	for i, it := range items {
		t0 := it.toks[0]
		if d, ok := directives[i]; ok {
			// //goesm:import (goesm's JavaScript imports): the function
			// without a body or the variable it precedes is declared at
			// package level, directive first, so that goesm finds it there.
			name, ok := jsImportName(it.toks)
			if !ok {
				diag(d.off, "//goesm:import must precede a function without a body or a var declaration")
				continue
			}
			// The directive and the declaration are copied together with
			// the comments between them, after one //line comment: a
			// //line comment between them would end the doc comment goesm
			// reads, and the copy keeps every line and column of both.
			// A blank line ends the doc comment, as in a Go file, so it is
			// an error rather than a directive goesm would not see.
			if blankLine(text(d.end, it.start())) {
				diag(d.off, "//goesm:import must be directly followed by the declaration, without a blank line")
				continue
			}
			l, c := pos(d.off)
			directive(&imported, l, c)
			imported.WriteString(text(d.off, it.end()))
			imported.WriteByte('\n')
			kind := "import"
			if t0.tok == token.FUNC {
				kind = "func"
			}
			bind(name, kind)
			importsDone = true
			continue
		}
		switch t0.tok {
		case token.IMPORT:
			if importsDone {
				diag(t0.off, "imports must come before other code in %s", block)
				continue
			}
			src := text(it.start(), it.end())
			if in.JSImports {
				var ok bool
				if src, ok = splitJSImports(it, src, &out, diag); !ok {
					continue
				}
			}
			l, c := pos(it.start())
			directive(&header, l, c)
			header.WriteString(src)
			header.WriteByte('\n')
			continue
		case token.FUNC:
			if len(it.toks) > 1 && it.toks[1].tok == token.IDENT {
				name := it.toks[1]
				if len(it.toks) > 2 && it.toks[2].tok == token.LBRACK {
					diag(t0.off, "generic function %s cannot be declared in %s; declare it in a Go package", name.lit, block)
					continue
				}
				lbrace := bodyStart(it.toks[2:])
				if lbrace < 0 {
					diag(t0.off, "function %s has no body", name.lit)
					continue
				}
				if in.Astro {
					if export, ok := astroFuncs[name.lit]; ok {
						// An export of the page is a function of the
						// package, as Astro calls it outside any render.
						l, c := pos(it.start())
						directive(&exported, l, c)
						exported.WriteString(text(it.start(), it.end()))
						exported.WriteByte('\n')
						out.AstroExports = append(out.AstroExports, AstroExport{Name: export, Func: name.lit})
						importsDone = true
						continue
					}
				}
				sig := text(name.end, lbrace)
				// func Name(...) {...}  becomes  Name=func(...) {...}
				// "Name=func" is as long as "func Name", so every column
				// after it stays where it was in the .vue file.
				l, c := pos(t0.off)
				directive(&hoisted, l, c)
				fmt.Fprintf(&hoisted, "var %s func%s\n", name.lit, sig)
				directive(&body, l, c)
				fmt.Fprintf(&body, "%s=func%s%s\n", name.lit, strings.Repeat(" ", name.off-t0.end-1), text(name.end, it.end()))
				bind(name, "func")
				importsDone = true
				continue
			}
			if isMethod(it.toks) {
				// A method is declared at package level, with the block's
				// types: it sees the package's names, not the setup's.
				importsDone = true
				l, c := pos(it.start())
				directive(&decls, l, c)
				decls.WriteString(text(it.start(), it.end()))
				decls.WriteByte('\n')
				continue
			}
		case token.CONST, token.TYPE:
			if t0.tok == token.TYPE && len(it.toks) > 2 && it.toks[1].tok == token.IDENT && it.toks[1].lit == PropsType {
				if it.toks[2].tok != token.STRUCT {
					diag(it.toks[1].off, "%s must be a struct type", PropsType)
					continue
				}
				// Props is the setup function's parameter type, so it is
				// declared at package level.
				out.Props = true
				props = propFields(it.toks[3:])
				out.PropKeys, out.PropDefaults, out.PropOptional = props.keys, props.defaults, props.optional
				// The template reads the props as props.Field.
				bind(tok{off: it.toks[1].off, lit: "props"}, "var")
				importsDone = true
				l, c := pos(it.start())
				directive(&propsDecl, l, c)
				propsDecl.WriteString(text(it.start(), it.end()))
				propsDecl.WriteByte('\n')
				continue
			}
			// Constants and types have no run-time effect; they are declared
			// at package level, so that Props, the //goesm:import
			// declarations and methods can use them, and before the
			// setup's code, whose hoisted function signatures use them.
			if t0.tok == token.CONST {
				for _, n := range declNames(it.toks[1:]) {
					bind(n, "const")
				}
				if in.Astro {
					out.AstroExports = append(out.AstroExports, constExports(it.toks[1:], diag)...)
				}
			}
			importsDone = true
			l, c := pos(it.start())
			directive(&decls, l, c)
			decls.WriteString(text(it.start(), it.end()))
			decls.WriteByte('\n')
			continue
		case token.VAR:
			for _, n := range declNames(it.toks[1:]) {
				bind(n, "var")
			}
		default:
			for _, n := range defineNames(it.toks) {
				bind(n, "var")
			}
		}
		importsDone = true
		l, c := pos(it.start())
		directive(&body, l, c)
		body.WriteString(text(it.start(), it.end()))
		body.WriteByte('\n')
	}

	out.Exposes = exposes(items)

	var b strings.Builder
	b.WriteString("// Code generated by gosfc. DO NOT EDIT.\n")
	b.WriteString(header.String())
	b.WriteString(imported.String())
	b.WriteString(decls.String())
	b.WriteString(exported.String())
	var params []string
	if out.Props {
		b.WriteString(propsDecl.String())
		tag(&b)
		fmt.Fprintf(&b, "func %s() any { return %s{} }\n", PropsFunc, PropsType)
		params = append(params, "props "+PropsType)
	}
	if out.UsesAstro {
		params = append(params, "gosfcAstro gosfcjs.Value")
	}
	tag(&b)
	fmt.Fprintf(&b, "func %s(%s) func(string) any {\n", SetupFunc, strings.Join(params, ", "))
	if out.UsesAstro {
		b.WriteString("Astro := gosfcastro.Context{Value: gosfcAstro}\n_ = Astro\n")
	}
	b.WriteString(hoisted.String())
	b.WriteString(body.String())
	tag(&b)
	names := append([]Binding(nil), out.Bindings...)
	sort.Slice(names, func(i, j int) bool { return names[i].Name < names[j].Name })
	var returned []Binding
	for _, bd := range names {
		if in.Used == nil || slices.Contains(in.Used, bd.Name) {
			returned = append(returned, bd)
		} else if bd.Kind != "const" {
			// A variable the template does not read is still declared
			// and not necessarily used by the block.
			fmt.Fprintf(&b, "_ = %s\n", bd.Name)
		}
	}
	b.WriteString("return func(gosfcBinding string) any {\nswitch gosfcBinding {\n")
	for _, bd := range returned {
		fmt.Fprintf(&b, "case %s:\nreturn %s\n", strconv.Quote(bd.Name), bd.Name)
	}
	if out.Props {
		// The bridge passes the props that change, one at a time, so that
		// the others are not converted again.
		fmt.Fprintf(&b, "case %s:\nreturn func(p %s, key string) bool {\nswitch key {\n", strconv.Quote(SetPropsBinding), PropsType)
		b.WriteString("case \"\":\nprops = p\n")
		done := map[string]bool{}
		for _, key := range props.keys {
			if done[key] {
				continue
			}
			done[key] = true
			fmt.Fprintf(&b, "case %s:\n", strconv.Quote(key))
			for i, k := range props.keys {
				if k == key {
					fmt.Fprintf(&b, "props.%s = p.%[1]s\n", props.names[i])
				}
			}
		}
		b.WriteString("default:\nreturn false\n}\nreturn true\n}\n")
	}
	b.WriteString("}\nreturn nil\n}\n}\n")
	out.Go = b.String()
	// The errors of a file that does not parse are for goesm to report.
	f, _ := parser.ParseFile(fset, "", out.Go, parser.SkipObjectResolution)
	if f == nil {
		return out
	}
	set := assignments(f)
	for i, bd := range out.Bindings {
		switch bd.Kind {
		case "func":
			// The file itself declares func Name() {} as Name=func() {}.
			out.Bindings[i].Assigned = set[bd.Name] > 1
		case "import":
			out.Bindings[i].Assigned = set[bd.Name] > 0
		}
	}
	if vuePackageName(items) != "" {
		out.Emits = emits(fset, f)
	}
	return out
}

// usesAstro reports whether the block reads the identifier Astro.
func usesAstro(items []item) bool {
	for _, it := range items {
		for i, t := range it.toks {
			if t.tok == token.IDENT && t.lit == "Astro" && (i == 0 || it.toks[i-1].tok != token.PERIOD) {
				return true
			}
		}
	}
	return false
}

// constExports returns the exports of a page among the constants declared
// by the tokens after const: Prerender and Partial, whose value must be the
// literal true or false, as Astro reads it from the source.
func constExports(toks []tok, diag func(int, string, ...any)) []AstroExport {
	var out []AstroExport
	specs := [][]tok{toks}
	if len(toks) > 0 && toks[0].tok == token.LPAREN {
		specs = nil
		var spec []tok
		for _, t := range toks[1:] {
			if t.tok == token.SEMICOLON || t.tok == token.RPAREN {
				if len(spec) > 0 {
					specs = append(specs, spec)
				}
				spec = nil
				continue
			}
			spec = append(spec, t)
		}
	}
	for _, sp := range specs {
		if len(sp) == 0 || sp[0].tok != token.IDENT {
			continue
		}
		name, ok := astroConsts[sp[0].lit]
		if !ok {
			continue
		}
		if len(sp) != 3 || sp[1].tok != token.ASSIGN || sp[2].tok != token.IDENT || (sp[2].lit != "true" && sp[2].lit != "false") {
			diag(sp[0].off, "%s exports %s of the page, which Astro reads as a literal: declare it as const %s = true (or false)", sp[0].lit, name, sp[0].lit)
			continue
		}
		out = append(out, AstroExport{Name: name, Value: sp[2].lit})
	}
	return out
}

// isJSImport reports whether the comment is a //goesm:import directive.
func isJSImport(comment string) bool {
	rest, ok := strings.CutPrefix(comment, "//goesm:import")
	return ok && (rest == "" || rest[0] == ' ' || rest[0] == '\t')
}

// jsImportName returns the name token declared by an item that a //goesm:import
// directive may precede: `func name(...) ...` without a body, or
// `var name T`.
func jsImportName(toks []tok) (tok, bool) {
	if len(toks) < 2 || toks[1].tok != token.IDENT {
		return tok{}, false
	}
	switch toks[0].tok {
	case token.FUNC:
		return toks[1], bodyStart(toks[2:]) < 0
	case token.VAR:
		return toks[1], true
	}
	return tok{}, false
}

// splitJSImports takes the imports of JavaScript modules out of an import
// declaration. It returns the declaration's text with their specs blanked
// out, and false when nothing of the declaration is left for Go.
func splitJSImports(it item, src string, out *Output, diag func(int, string, ...any)) (string, bool) {
	b := []byte(src)
	base := it.start()
	toks := it.toks[1:]
	grouped := len(toks) > 0 && toks[0].tok == token.LPAREN
	goSpecs := 0
	var spec []tok
	flush := func() {
		if len(spec) == 0 {
			return
		}
		last := spec[len(spec)-1]
		path, err := strconv.Unquote(last.lit)
		if last.tok != token.STRING || err != nil || !IsJSImport(path) {
			goSpecs++
			spec = nil
			return
		}
		switch {
		case len(spec) != 2 || spec[0].tok != token.IDENT:
			diag(spec[0].off, "the import of JavaScript module %s needs a name: import Name %s", last.lit, last.lit)
		default:
			out.JSImports = append(out.JSImports, JSImport{Name: spec[0].lit, Path: path})
		}
		for i := spec[0].off - base; i < last.end-base; i++ {
			if b[i] != '\n' {
				b[i] = ' '
			}
		}
		spec = nil
	}
	for _, t := range toks {
		switch t.tok {
		case token.LPAREN, token.RPAREN:
			if grouped {
				continue
			}
		case token.SEMICOLON:
			flush()
			continue
		}
		spec = append(spec, t)
	}
	flush()
	return string(b), grouped || goSpecs > 0
}

// bodyStart returns the offset of the "{" that opens a function body in the
// tokens after the function name: the first "{" at depth 0 that does not
// belong to a struct or interface type in the signature.
func bodyStart(toks []tok) int {
	depth := 0
	for i, t := range toks {
		switch t.tok {
		case token.LPAREN, token.LBRACK:
			depth++
		case token.RPAREN, token.RBRACK:
			depth--
		case token.LBRACE:
			if depth == 0 && (i == 0 || (toks[i-1].tok != token.STRUCT && toks[i-1].tok != token.INTERFACE)) {
				return t.off
			}
			depth++
		case token.RBRACE:
			depth--
		}
	}
	return -1
}

// isMethod reports whether func ( ... ) is followed by a name, i.e. a method
// declaration rather than a function literal.
func isMethod(toks []tok) bool {
	if len(toks) < 2 || toks[1].tok != token.LPAREN {
		return false
	}
	depth := 0
	for i := 1; i < len(toks); i++ {
		switch toks[i].tok {
		case token.LPAREN:
			depth++
		case token.RPAREN:
			depth--
			if depth == 0 {
				return i+1 < len(toks) && toks[i+1].tok == token.IDENT
			}
		}
	}
	return false
}

// declNames returns the names declared by the tokens after var or const:
// `a, b T = ...` or a parenthesized group of such specs.
func declNames(toks []tok) []tok {
	if len(toks) == 0 {
		return nil
	}
	if toks[0].tok != token.LPAREN {
		return identList(toks)
	}
	var names []tok
	depth := 0
	var spec []tok
	for _, t := range toks {
		switch t.tok {
		case token.LPAREN, token.LBRACK, token.LBRACE:
			depth++
			if depth == 1 {
				continue
			}
		case token.RPAREN, token.RBRACK, token.RBRACE:
			depth--
			if depth == 0 {
				names = append(names, identList(spec)...)
				spec = nil
				continue
			}
		case token.SEMICOLON:
			if depth == 1 {
				names = append(names, identList(spec)...)
				spec = nil
				continue
			}
		}
		spec = append(spec, t)
	}
	return names
}

func identList(toks []tok) []tok {
	var names []tok
	for i := 0; i < len(toks); i += 2 {
		if toks[i].tok != token.IDENT {
			break
		}
		names = append(names, toks[i])
		if i+1 >= len(toks) || toks[i+1].tok != token.COMMA {
			break
		}
	}
	return names
}

// defineNames returns the names of a short variable declaration
// `a, b := ...`, or nil for any other statement.
func defineNames(toks []tok) []tok {
	names := identList(toks)
	n := 2*len(names) - 1
	if len(names) == 0 || n >= len(toks) || toks[n].tok != token.DEFINE {
		return nil
	}
	return names
}

// blankLine reports whether src, the text between a directive and the
// declaration after it (white space and comments), has a blank line outside
// its comments.
func blankLine(src string) bool {
	fset := token.NewFileSet()
	file := fset.AddFile("", -1, len(src))
	var s scanner.Scanner
	s.Init(file, []byte(src), nil, scanner.ScanComments)
	prev := 0
	for {
		p, t, lit := s.Scan()
		if t != token.COMMENT {
			break
		}
		off := file.Offset(p)
		if strings.Count(src[prev:off], "\n") > 1 {
			return true
		}
		prev = off + len(lit)
	}
	return strings.Count(src[prev:], "\n") > 1
}

// assignments counts, by name, the assignments to a variable in the file, and
// the places that take its address, through which it may be assigned to. Names
// are not resolved, so a local variable counts for one of the block of the
// same name.
func assignments(f *ast.File) map[string]int {
	out := map[string]int{}
	add := func(xs ...ast.Expr) {
		for _, x := range xs {
			if x == nil {
				continue // for range xs
			}
			if id, ok := ast.Unparen(x).(*ast.Ident); ok {
				out[id.Name]++
			}
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.AssignStmt:
			if n.Tok != token.DEFINE {
				add(n.Lhs...)
			}
		case *ast.RangeStmt:
			if n.Tok == token.ASSIGN {
				add(n.Key, n.Value)
			}
		case *ast.UnaryExpr:
			if n.Op == token.AND {
				add(n.X)
			}
		}
		return true
	})
	return out
}

// emits returns the events the block emits: the first arguments that are
// constant strings in the calls of what vue.Emitter() returns, or of a
// variable set to it (emit := vue.Emitter(), then emit("picked", ...)),
// wherever in the block they are. f is the synthetic file. An emitter is
// not followed through parameters and results, nor is a variable that is also
// set to something else: Vue warns in development of an event that is missing
// here, but not of one that is wrong. The result is nil when the block does
// not call vue.Emitter().
//
// Which emit and which constant a name means follows from Go's scopes, so
// go/types resolves the file, without its imports: what their packages
// declare has no type, and the errors are for goesm to report.
func emits(fset *token.FileSet, f *ast.File) []string {
	vue := types.NewPackage(VuePackage, "vue")
	emitter := types.NewFunc(token.NoPos, vue, "Emitter", types.NewSignatureType(nil, nil, nil, nil, nil, false))
	vue.Scope().Insert(emitter)
	vue.MarkComplete()
	conf := types.Config{
		Importer: importerFunc(func(path string) (*types.Package, error) {
			if path == VuePackage {
				return vue, nil
			}
			return nil, errors.New("not read")
		}),
		Error: func(error) {},
	}
	info := types.Info{
		Types: map[ast.Expr]types.TypeAndValue{},
		Defs:  map[*ast.Ident]types.Object{},
		Uses:  map[*ast.Ident]types.Object{},
	}
	conf.Check(f.Name.Name, fset, []*ast.File{f}, &info)

	// What each variable is set to, nil for what is not an expression here.
	values := map[types.Object][]ast.Expr{}
	set := func(name, value ast.Expr) {
		if id, ok := ast.Unparen(name).(*ast.Ident); ok {
			if o := info.ObjectOf(id); o != nil {
				values[o] = append(values[o], value)
			}
		}
	}
	setAll := func(names, to []ast.Expr) {
		for i, name := range names {
			if len(names) == len(to) {
				set(name, to[i])
			} else {
				set(name, nil) // a result of a call
			}
		}
	}
	var calls []*ast.CallExpr
	for n := range ast.Preorder(f) {
		switch n := n.(type) {
		case *ast.AssignStmt:
			setAll(n.Lhs, n.Rhs)
		case *ast.ValueSpec:
			if len(n.Values) > 0 {
				names := make([]ast.Expr, len(n.Names))
				for i, name := range n.Names {
					names[i] = name
				}
				setAll(names, n.Values)
			}
		case *ast.RangeStmt:
			set(n.Key, nil)
			set(n.Value, nil)
		case *ast.UnaryExpr:
			if n.Op == token.AND {
				set(n.X, nil) // through the pointer
			}
		case *ast.Field: // a parameter or a result
			for _, name := range n.Names {
				set(name, nil)
			}
		case *ast.CallExpr:
			calls = append(calls, n)
		}
	}
	// follow reports whether every value of e that is not one of the variables
	// in seen, already followed, is vue.Emitter(), and sets found at one that
	// is.
	var follow func(e ast.Expr, seen map[types.Object]bool, found *bool) bool
	follow = func(e ast.Expr, seen map[types.Object]bool, found *bool) bool {
		switch e := ast.Unparen(e).(type) {
		case *ast.CallExpr:
			var name *ast.Ident
			switch f := ast.Unparen(e.Fun).(type) {
			case *ast.Ident:
				name = f
			case *ast.SelectorExpr:
				name = f.Sel
			}
			if name != nil && info.Uses[name] == emitter {
				*found = true
				return true
			}
		case *ast.Ident:
			o := info.Uses[e]
			if seen[o] {
				return true
			}
			seen[o] = true
			for _, v := range values[o] {
				if !follow(v, seen, found) {
					return false
				}
			}
			return len(values[o]) > 0
		}
		return false
	}
	// Variables that are only set to each other have no value at all.
	isEmitter := func(e ast.Expr) bool {
		found := false
		return follow(e, map[types.Object]bool{}, &found) && found
	}
	var events []string
	for _, c := range calls {
		if isEmitter(c) && events == nil {
			events = []string{}
		}
		if len(c.Args) == 0 || !isEmitter(c.Fun) {
			continue
		}
		if v := info.Types[c.Args[0]].Value; v != nil && v.Kind() == constant.String && !slices.Contains(events, constant.StringVal(v)) {
			events = append(events, constant.StringVal(v))
		}
	}
	return events
}

type importerFunc func(path string) (*types.Package, error)

func (f importerFunc) Import(path string) (*types.Package, error) { return f(path) }

// exposes returns the names the block exposes: the string literals that are
// the first argument of a call vue.Expose("name", ...), wherever in the block
// they are.
func exposes(items []item) []string {
	vueName := vuePackageName(items)
	if vueName == "" || vueName == "_" {
		return nil
	}
	var names []string
	seen := map[string]bool{}
	for _, it := range items {
		t := it.toks
		for i := range t {
			j := i
			if vueName != "." {
				if t[i].tok != token.IDENT || t[i].lit != vueName || i+1 >= len(t) || t[i+1].tok != token.PERIOD {
					continue
				}
				j = i + 2
			}
			if j+2 >= len(t) || t[j].tok != token.IDENT || t[j].lit != "Expose" || t[j+1].tok != token.LPAREN || t[j+2].tok != token.STRING {
				continue
			}
			if n, err := strconv.Unquote(t[j+2].lit); err == nil && !seen[n] {
				seen[n] = true
				names = append(names, n)
			}
		}
	}
	return names
}

// vuePackageName returns the name the block imports gosfc's vue package by
// ("." for a dot import), or "".
func vuePackageName(items []item) string {
	name := ""
	for _, it := range items {
		if it.toks[0].tok == token.IMPORT {
			if n := importName(it.toks[1:], VuePackage); n != "" {
				name = n
			}
		}
	}
	return name
}

// importName returns the name an import declaration, given the tokens after
// `import`, imports the package path by ("." for a dot import), or "" when
// it does not import it.
func importName(toks []tok, path string) string {
	for i, t := range toks {
		if p, err := strconv.Unquote(t.lit); t.tok != token.STRING || err != nil || p != path {
			continue
		}
		if i > 0 && toks[i-1].tok == token.IDENT {
			return toks[i-1].lit
		}
		if i > 0 && toks[i-1].tok == token.PERIOD {
			return "."
		}
		return path[strings.LastIndex(path, "/")+1:]
	}
	return ""
}

// propsFields are the exported fields of the Props struct.
type propsFields struct {
	keys     []string          // as goesm's JS calling ABI names them: the js tag, or else as encoding/json does (the json tag name, or the field name)
	names    []string          // their Go names, by the same index
	defaults map[string]string // their `default:"..."` tags, by key
	optional []string          // the keys of those the parent may leave out by their declaration (a default tag, omitempty or a pointer type)
}

// propFields reads the fields of a struct type, given the tokens after
// `struct`, without the embedded ones.
func propFields(toks []tok) propsFields {
	var out propsFields
	depth := 0
	var field []tok
	flush := func() {
		f := field
		field = nil
		names := identList(f)
		if len(names) == 0 || len(f) <= 2*len(names)-1 {
			return // no field, or an embedded one
		}
		var tag reflect.StructTag
		if f[len(f)-1].tok == token.STRING {
			if raw, err := strconv.Unquote(f[len(f)-1].lit); err == nil {
				tag = reflect.StructTag(raw)
			}
		}
		j, jopts, _ := strings.Cut(tag.Get("json"), ",")
		if js, ok := tag.Lookup("js"); ok {
			j, jopts, _ = strings.Cut(js, ",")
		}
		if j == "-" {
			return
		}
		def, hasDef := tag.Lookup("default")
		opt := hasDef || f[2*len(names)-1].tok == token.MUL || slices.Contains(strings.Split(jopts, ","), "omitempty")
		for _, n := range names {
			if !token.IsExported(n.lit) {
				continue
			}
			key := n.lit
			if j != "" {
				key = j
			}
			out.keys = append(out.keys, key)
			out.names = append(out.names, n.lit)
			if opt {
				out.optional = append(out.optional, key)
			}
			if hasDef {
				if out.defaults == nil {
					out.defaults = map[string]string{}
				}
				out.defaults[key] = def
			}
		}
	}
	for _, t := range toks {
		switch t.tok {
		case token.LBRACE, token.LPAREN, token.LBRACK:
			depth++
			if depth == 1 {
				continue
			}
		case token.RBRACE, token.RPAREN, token.RBRACK:
			depth--
			if depth == 0 {
				flush()
				return out
			}
		case token.SEMICOLON:
			if depth == 1 {
				flush()
				continue
			}
		}
		if depth >= 1 {
			field = append(field, t)
		}
	}
	return out
}
