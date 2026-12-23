# gosfc architecture

English | [日本語](ARCHITECTURE.ja.md)

gosfc is a thin integration layer for treating the `<script setup lang="go">` of a Vue SFC, and the Go frontmatter (`---go`) and `<script lang="go">` of an `.astro` file, as real Go.
goesm compiles Go, the Vue tooling handles SFCs and templates, Astro handles `.astro` templates, pages and SSR, and Vite / Rolldown handle the build. gosfc only connects them. The diagram below follows a `.vue` file; §9 describes `.astro` files.

## 1. Responsibility boundaries

```
Vue SFC (.vue)
  │  parse with @vue/compiler-sfc (Vue tooling)
  ▼
gosfc ─────────────── finds <script setup lang="go">, builds synthetic Go,
  │                    and connects goesm's output to a <script setup> Vue can handle
  ▼
goesm ─────────────── resolves and type-checks with the Go toolchain (go list / go/parser / go/types),
  │                    and lowers Go semantics to TypeScript
  ▼
TypeScript (ESM) + source map
  │
  ▼
Vue / Vite ────────── @vitejs/plugin-vue handles template / style / HMR, Vite transforms TS,
  │                    Rolldown bundles
  ▼
Astro ─────────────── routing / SSR / SSG / islands / client:* / HTML
```

| Layer | Responsible for | Not responsible for |
|---|---|---|
| gosfc | Detecting the Go block in `.vue` and the Go frontmatter / `<script lang="go">` in `.astro`, building synthetic Go, invoking goesm, exposing template bindings, preserving positions, the Vite plugin, the Astro integration | Go parsing / type checking / module and package resolution / lowering, compiling templates and styles, bundling, SSR |
| goesm | The Go package graph, Go Modules, parsing, type checking, Go semantics, lowering to TypeScript, TS→Go source maps | Anything about Vue / SFCs / Astro |
| Vue tooling | SFC parsing, template compilation, scoped CSS, HMR decisions | Go |
| Vite / Rolldown | Dev server, TS→JS, bundling, source map composition | Go, SFCs |
| Astro | Pages, SSR, SSG, islands, `client:*` | Go, the contents of SFCs |

## 2. Repository layout

```
cmd/gosfc/          The Go-side CLI (`gosfc synth`). Added to the app's go.mod as a tool
vue/, astro/        Go packages for the app: vue (reactivity, hooks, emits of a component) and astro (Astro's
                    global and the context of endpoints and middleware)
internal/synth/     <script setup lang="go"> (and the Go of .astro files) → synthetic Go (uses go/scanner; go/parser and go/types on the finished file for assignments and event names)
packages/vite/      @gosfc/vite: the Vite plugin. src/compile.js is the core of the SFC and .astro transforms,
                    src/program.js keeps the Go of the app as one goesm program per environment, and divides the
                    browser's between the components for a build,
                    src/goesm.js is the only boundary with goesm, runtime/bridge.js handles template bindings,
                    runtime/astro.js the bindings of a Go frontmatter, runtime/convert.js the binding values and props of both,
                    src/language.js (vue-language-plugin.cjs) the TypeScript view of Go components for vue-tsc (§13),
                    src/blocking.js finds Go that blocks where a Vue component cannot wait (§6), runtime/handles.js
                    shows Go objects to templates (§6), src/index.d.ts the package's types
packages/astro/     @gosfc/astro: an integration that only configures @gosfc/vite (+ @astrojs/vue if installed),
                    and re-exports its Vue language plugin; src/index.d.ts is its types
examples/astro/     The PoC (Astro → Vue → gosfc → goesm → Vite), and an .astro page written in Go
examples/astro-go/  Go in .astro files only, without Vue installed, with an endpoint and a middleware in Go
tests/              Node tests (Astro build, Vite build / SSR / HMR, diagnostics) and fixtures
```

There is no separate `core` package. `packages/vite/src/compile.js` plays the role of the core: the Vite plugin and the Vue language plugin (§13) use it from the same package. It will be split out once a formatter or language server needs the same processing.

## 3. Processing flow

1. `@gosfc/vite` (`enforce: "pre"`) transforms only those main requests for `.vue` files that contain `<script setup lang="go">`. Other `.vue` files (`lang="ts"`, a plain `<script setup>`) are left untouched and processed by `@vitejs/plugin-vue` as usual.
2. The descriptor is obtained with `parse` from `@vue/compiler-sfc`. gosfc does not have its own Vue parser.
3. The Go block is passed to `go tool gosfc synth`, which returns the synthetic Go and the list of top-level bindings (§4).
4. The synthetic Go is passed to `go tool goesm emit-ts -overlay` (§5) together with the synthetic Go of every other Go block of the app and the packages its JavaScript imports with `go:`: the Go of a Go module is one goesm program per environment (`packages/vite/src/program.js`): the browser's program leaves out the Go only the server runs (Go frontmatter, and the `go:` imports of `.astro` frontmatter and of the files the `serverOnly` option names), since goesm's output for a package depends on the whole program. On success it returns TypeScript and a source map per package; on failure it returns diagnostics at `.vue` positions.
5. Only the Go block is replaced with the following `<script setup lang="ts">`. The template, `<style>`, `<style scoped>`, and a plain `<script>` are not changed by a single byte. The line count is preserved too, so the positions of later blocks do not shift.

   ```ts
   import { GosfcSetup as __gosfc_setup } from "go:example.com/app/src/features/cart/_gosfc/summary_vue";
   import { useGo as __gosfc_useGo } from "gosfc:bridge.js";
   const __gosfc = __gosfc_useGo(__gosfc_setup, "7a4085be24760462", false, 1);
   const total = __gosfc.binding("total");
   const Clear = (...args) => __gosfc.call(0, "Clear", args);
   ```

6. From here on, `@vitejs/plugin-vue` compiles the template / style as for an ordinary Vue SFC. The plugin resolves `go:` imports to goesm's output (virtual modules with ids `gosfc:goesm/<import path>.ts`, and `gosfc:goesm/@goesm/runtime/*.ts` for the runtime), and leaves TypeScript to Vite's own transform. The code goesm emits for a package depends on the whole program (which methods are called through interfaces, whether a function value may block), so separate programs per component would each emit, and run, their own copy of a package the components share, with its own copy of the package's variables. One program lowers each package once: a package-level `vue.Ref` is one Ref for every component, as in a Go binary. (When the Vite root holds several Go modules, the programs after the first add their number to the ids.)
7. When a module that is not generated by gosfc (`.js`, `.ts`, `.astro`, or the TypeScript or JavaScript `<script>` of a `.vue` file) imports `go:<import path>`, the package becomes an entry of the program of the Go module the importing file belongs to. The `.go` files become watched files of that module, and editing them reloads the module.
8. The program starts from what a scan of the Vite root finds (Go blocks of `.vue` and `.astro` files and `go:` imports of JavaScript modules; hidden directories, `node_modules`, the build output and directories marked with `CACHEDIR.TAG`, such as Cargo's `target`, are skipped; a build also follows the imports of these files out of the root and into `node_modules`; the plugin's `entries` option names files in the directories skipped, such as the modules `@gosfc/astro` generates for Go routes and middleware), so that the first compilation is already the whole app and no module is served from an incomplete program. A block whose Go does not compile is left out of the program and reports its error for its own file; an error in a `.go` file is the error of every block. When a build that is not watched reaches Go that the scan does not find (outside the root, imported with a computed path or by a plugin), Vite has already read some of the modules, and these stay as they are. If one of them would be another one with what joins, for example with a method that nothing called before, the build fails with an error that names the packages.
9. A build for the browser (not a watched one) serves the modules divided between the entries of the program (`emit-ts -parts`, §5): what the same components use of a package is a module of its own, `gosfc:goesm/<import path>.ts`, `<import path>$1.ts` and so on. A bundler puts a module in one chunk, so a page would load all that the other pages use of the packages they share. Every part except the one with the package's initialization is served without side effects, so the bundler leaves out those that nothing uses. The division is that of the first compilation: the parts stay as they are when Go that the scan does not find joins, the packages that join are served whole, and these import a divided package from `<import path>$all.ts`, which exports what all its parts do.

## 4. Synthetic Go

`<script setup lang="go">` is not a Go source file; like Vue's `<script setup>`, it is "a body that runs once per component instance". gosfc reassembles it into an ordinary Go file.

```go
//line /abs/Summary.vue:7:1
package summary_vue

//line /abs/Summary.vue:8:1
import cart "example.com/app/src/features/cart/pkg"

//line /abs/Summary.vue:7:1
func GosfcSetup() func(string) any {
//line /abs/Summary.vue:10:1
items := []cart.Item{{Price: 100, Quantity: 2}}
//line /abs/Summary.vue:12:1
total := cart.Total(items)
//line /abs/Summary.vue:7:1
return func(gosfcBinding string) any {
	switch gosfcBinding {
	case "items": return items
	case "total": return total
	}
	return nil
}
}
```

* All user text is copied verbatim after `//line` directives. Go syntax is not changed. Diagnostics and source maps from go/parser, go/types, and goesm all point at positions in the `.vue` file. Positions in the generated file itself (`_gosfc/.../setup.go`) are never visible to the user.
* Order: const / type declarations and methods at package level; in the setup function, a `var F func(...)` for each `func F(...)` → the rest in the original order. `func F() {...}` is replaced with `F=func() {...}`. `F=func` has the same length as `func F`, so columns do not shift either. Functions can refer to each other and recurse, and the bodies run from top to bottom (as in Vue's `setup()`). Calling a function before its declaration causes a nil func panic.
* A `var` or a function without a body preceded by goesm's `//goesm:import` directive (a Vue component, a TypeScript function, any value of an ES module) is declared at package level with its directive, which is placed right before it with a `//line` directive giving the declaration's own position (a `//line` between them would end the doc comment goesm reads). goesm resolves a relative module against the `.vue` file named by the `//line` directive, and `@gosfc/vite` turns its import of that file into an absolute path, which Vite loads like any other module. A `js.Value` binding reaches the template as the value it holds, so a component works as `<Badge />`.
* The returned lookup function is the entry point for template bindings. `GosfcSetup` is an exported function of the component's package, so goesm's [JS calling ABI](https://github.com/goesm-dev/goesm/blob/main/docs/js-exports.md) converts the lookup function's argument and results: each value reaches JavaScript converted by its dynamic type. The lookup returns only the bindings the template uses: `@gosfc/vite` compiles the template with `@vue/compiler-sfc` and passes synth the names it reads from the setup scope (`_ctx.x`, the components and directives it resolves, static `ref="..."` values, and the identifiers of `v-bind()` in `<style>`) as `used`. The glue declares only those, so goesm can drop or inline the rest. (When the template cannot be compiled, or is not HTML, every binding is used.) The others are still referenced as `_ = x`, so a variable used only from the template does not trigger Go's "declared and not used" error. Unused imports are a Go error as usual.
* The package is placed in `_gosfc/<name>_vue/` under the same directory as the `.vue` file; this directory does not exist on disk (it is passed through goesm's overlay). The import path therefore becomes `<module>/<dir>/_gosfc/<name>_vue`, and `internal/` visibility works relative to the `.vue` file's location, just as in ordinary Go. A directory whose name an import path cannot hold (the `[id]` of a dynamic route, a name that is not ASCII) moves below the `_gosfc` of the nearest directory above it that has a valid name, with the other characters written as `~<code point>~`: `src/pages/[id]/edit.astro` is `<module>/src/pages/_gosfc/~5b~id~5d~/edit_astro`. Nothing is written to the user's source tree.
* When the block declares `type Props struct {...}`, that type is placed at package level and the setup function becomes `func GosfcSetup(props Props)`. gosfc also generates `func GosfcProps() any { return Props{} }`, which reaches JavaScript as a plain object keyed as goesm's ABI names the fields (the `js` tag, or else the JSON name); the glue declares the fields, those of an embedded struct too, as Vue props (`defineProps(propOptions(GosfcProps, defaults))`, named by those keys with leading capitals lowered, and by the Go field name as well where that is another; `propOptions` of the bridge makes a field whose zero value is a boolean a `Boolean` prop, so that Vue casts a bare attribute to `true`, and gives a field with a `default` tag its default), and the bridge passes an object of the props that are given to the setup function, whose ABI converts it to Props. The lookup function also returns a setter (`gosfc:props`) that sets one field, by its key, from a Props value, or replaces the props as a whole. Other attributes (`class`, `style`, listeners) fall through to the root element as in any Vue component. The types of Props fields may be imported types, built-in types and the types the block declares, which are package-level types too.
* gosfc does not parse Go. `internal/synth` tokenizes with the standard `go/scanner`, determines top-level boundaries using only bracket depth and the semicolons the scanner inserts, and classifies each item and obtains its name by looking at its leading tokens (`import` / `func name` / `var` / `const` / `type` / `a, b :=`). All syntax and type errors are reported by the Go toolchain. The exceptions are read from the finished file: which functions the code assigns to again, with go/parser, and the events a block emits, with go/types (§13).
* The only diagnostics gosfc emits itself are for constraints outside Go: generic functions, the position of imports, binding names that collide with JavaScript reserved words (`new`, `class`, and so on), and `<script lang="go">` (without setup).
* `@gosfc/vite` also reports the names the template reads that nothing declares. The template compiled with `prefixIdentifiers` reads the component's names as `_ctx.x` simple expressions, each at its position in the template (the names of `v-for`, `v-slot` and `$event`, and the globals Vue allows, are not read from `_ctx`); a name that is not a binding, a declared prop, a `$` property or a top-level name of a plain `<script>` is an error there.

## 5. API boundary with goesm

The boundary is a single file, `packages/vite/src/goesm.js`. gosfc calls goesm's CLI at the version pinned by the tool directive in the app's go.mod (it gets the built binary with `go tool -n goesm`).

```
goesm emit-ts -overlay <overlay.json> -o <dir> [-parts <parts dir>] ./<rel>/_gosfc/<name>_vue ... <go: import path> ...
  Input:   overlay.json uses the go command's standard -overlay format {"Replace": {"/abs/.../setup.go": "<temporary file>", ...}}
           every package named is an entry of one program (goesm v0.0.1-beta.5 or newer)
  Output:  <dir>/<import path>.ts (+ .ts.map)      one module per Go package; maps point at .vue / .go
           <dir>/@goesm/runtime/*.ts               the goesm runtime (imports between modules and into the runtime use relative `.ts` paths)
           <parts dir>/<import path>.ts, $1.ts ... the same modules divided between the entries that use them, for a
                                                   build for the browser (goesm after v0.0.1-beta.9)
  Failure: exit 1, with "<file>:<line>:<col>: <message> [<layer>]" on stderr (layer is go/parser, go/types, go list, or goesm lowering)
```

Mapping to the conceptual `Compile(source, context) → { code, map, bindings, diagnostics }`: source = the synthetic Go in the overlay, context = the module directory and the package pattern, code / map = the output modules, diagnostics = stderr. gosfc already knows the bindings when it builds the synthetic Go, so it does not ask goesm for them.

Only one change was made on the goesm side for this PoC: adding `-overlay` to `build` / `emit-ts` (goesm PR #3, merged into main). It uses go/packages' `Overlay` as is, so module and package resolution remain the go command's job. gosfc depends on neither the Go AST nor go/packages.

## 6. Template bindings

`runtime/bridge.js` calls `GosfcSetup()` once per component instance. The glue exposes a variable as a Vue `computed` (`binding`), a function as a function (`call`), and a constant or an imported component as its value (`constant`). synth reports the kind of each binding, and whether the block may assign another value to a function or an imported variable, which is then exposed as a variable.

* The lookup function returns the value of a binding as an `any`. Through the ABI, a function would be a new JavaScript function for each component, and every other value a new object on each read. With goesm after v0.0.1-beta.9 the bridge calls the lookup function's Go function itself (`goFuncOf` of the goesm runtime) and gets the interface value (`GoLookup` in `runtime/handles.js`): it calls a function with `callGoFunc`, reads a `vue.Ref` by calling its `Get` with `callGoMethod`, and converts a value with `goToJSAgain`, in the place of what it showed before, which makes objects only for what changed. That is for types whose values cross as copies only (`copies`); a value that may hold a handle, a function or a `js.Value`, and any value with an older goesm, is converted and then compared by `show`.
* What Go code changes are ordinary Go variables, which Vue cannot observe. So every time a Go function is called through a binding (an event handler, a call in the template), the instance's version is advanced: the bindings of variables read their values from Go again, and a render that called a Go function runs again. Only Vue's own reactivity and scheduler are used; there is no separate renderer or scheduler.
* Values are converted for the template by goesm's JS calling ABI (Go string → JS string, slice → array, struct → object, function → function). This is a snapshot: modifying it on the JS side does not change Go state. A JavaScript function that Go holds in a `js.Value` is wrapped like a Go function, so that a call of it reports a change too, unless it has properties of its own: an Astro component or a Vue functional component is known by them, and reaches the template as it is.
* The ABI hands out a pointer to a struct type with methods as the Go object itself (a handle), whose fields hold Go's own representation under their Go names. `runtime/handles.js` shows the template a view of each handle in a value instead: a plain object of the fields as `goToJS` of the struct type converts them (named by their `js` or `json` tags; a field holding another handle is a view made when it is read), whose non-enumerable exported methods call the handle's and report a change like any other call. A view passed back to Go (an argument of a Go function, a `vue.Ref`'s `Set`, a prop of a component with a Go block or of a Go frontmatter), also in an array or a plain object, is the handle again, so Go sees its own object. It uses the goesm runtime's `classTypes`, `Kind` and `goToJS`.
* Vue compares by identity what a component shows and passes to its children, while the ABI copies: a slice read again would be a new array of new objects, and every row of a table would render again because of a click next to it. `show` (`runtime/handles.js`) therefore compares a value with the one the same place showed before (the binding, or the function called with the same arguments in the render before) and gives the old one again where the two are equal, down to the elements of an array. Where elements were added, removed or sorted, an element is compared with the old one that has the same first field. A result that only the component's own elements show is not kept: the glue tells the bridge whether the template passes anything on (an argument of `useGo`, read from the compiled template by `src/compile.js`).
* Vue runs the setup synchronously, and a render shows what a call returns, so neither can wait for a Promise. Nor can a `computed`: Vue computes it when it is read, and follows only the refs its getter reads before it returns, so a `vue.Computed` whose getter blocks would return the value of the previous computation (the zero value at first, and in a server render) and would not follow what the getter reads after it waited. `src/blocking.js` reads the lowered TypeScript of the block's package (only when it has an `async` function): an async `GosfcSetup`, or the async closure of a binding that an interpolation or a directive other than `v-on` calls, is a compile-time error. So is a call of `vue.NewComputed` whose getter is async (also a function of another package, `vue.NewComputed(pkg.Load)`), or calls an async function (a method value), in the block's package or in a package it imports, directly or not. A getter that reaches `NewComputed` through a function value is not seen there; the Computed then panics in `Get`, which finds that the getter returned to Vue before it finished. The error names the chain of calls that blocks. goesm after v0.0.1-beta.9 explains it (`goesm emit-ts -blocking`, `<package>.blocking.json`): the chain goes down to the operation that waits, through the standard library and through the calls of interface methods and function values, where goesm names a method or function that blocks among those the call may reach; gosfc shows the line of each step and, where the line does not show the callee, goesm's explanation. With an older goesm, gosfc follows the first `await` of each function through the module and the modules it imports, mapped back to Go by the source maps, until a call into the standard library or one the module does not show (a method called through an interface, a function value).
* A binding holding a `vue.Ref` or `vue.Computed` (package `vue`, a goesm handle with the marker method `GosfcRef`) reads as `Get()`. The Ref's `Get` reads a Vue `shallowRef` and its `Set` triggers it, so Vue tracks the Ref in the binding's computed, in the render (for Go functions called from the template) and in watchers, whoever calls `Set`. The binding's computed is writable: `v-model` and `ref="..."` call `Set`, unless the value is the one the Ref already holds.
* A Go function called while Vue renders, or while it patches the page with what the component rendered (a function ref, `:ref="(el) => SetEl(el)"`, which Vue calls with every patch), does not advance the version: it would invalidate what the render read and make it run again, and call the function again, forever. Vue sets no current instance while it patches, so the bridge counts the time until the instance is mounted, and later the time from the component's `onBeforeUpdate` hook to its `onUpdated` hook (or to the end of the task), as the patch. Most components call Go only to render, so the bridge registers the two hooks at the first call that comes at another time. If that call was made in a patch after all, the component renders once more, with the hooks.
* With `type Props`, the bridge compares the props with those the Go side has before the component updates, passes each one that changed through the `gosfc:props` setter, and advances the version. The `vue` package's watchers and computeds made during setup read the props through the bridge (`instance.gosfcProps`), so they follow them and run before the component updates.
* `vue.Emitter` captures the instance's `emit` during setup. The glue declares the events synth finds (`emits`) with `defineEmits`, or Vue would take the parent's listener of one for an attribute, which falls through to the root element: `@click` on a component that emits `click` from its root `<button>` would be called twice. A block that calls `vue.Emitter()` and names no event synth can read declares none, so that Vue warns in development of the ones it emits. The `emits` option of a plain `<script>` takes the place of the glue's declaration, and so do options the glue cannot read (a variable, a spread).
* `vue.Expose` adds a getter to what the instance exposes to a parent (`instance.exposed`, which `defineExpose` sets in TypeScript) for each name; it shows the value as a binding's value is shown (functions report a change when called). synth reports the names passed to `vue.Expose` as string literals (`exposes`) for the view of §13.
* A Go function receives only as many arguments as it declares. The DOM event passed by `@click="Increment"` is not passed to `func Increment()`. Its arguments are converted by the ABI, structs and slices included, and a final `error` result is thrown. For a blocking Go function (one that returns a Promise), the update happens after it resolves.

## 7. Source maps and diagnostics

```
.vue ──//line──> synthetic Go ──goesm──> TypeScript ──Vite(oxc)──> JS ──Rolldown──> bundle
       positions stay in .vue via //line   map: TS → .vue / .go      Vite composes each stage's map
.vue ──MagicString──> rewritten .vue ──plugin-vue──> JS      (template / glue side)
```

* Go diagnostics (syntax, types, imports, goesm lowering constraints) are reported at `.vue` (or `.astro`) positions from the start. They are passed to Vite / Astro errors as `src/features/cart/Summary.vue:17:21: cannot use "x" ... [go/types]` with a code frame.
* For the generated code's map, gosfc simply returns the TS→Go map that goesm produces (whose sources are `.vue` and `.go`) from Vite's load hook, and leaves composition to Vite / Rolldown. Tests confirm that `Total(...)` in the bundle maps back to `Summary.vue:17` and `item.Price * item.Quantity` to `price.go:7`.
* When a Go panic occurs during dev SSR, the stack trace goes through Vite's `ssrFixStacktrace` and points at `TmpPanic.vue:6` (tested).

## 8. HMR

There is no custom HMR runtime. The decisions and updates are those of `@vitejs/plugin-vue` and Vite.

* On HMR, plugin-vue re-reads the file and compares the old and new descriptors. gosfc replaces the HMR context's `read()` in `handleHotUpdate`, so plugin-vue sees the compiled SFC. As a result, a template-only change causes a re-render (Go state is kept), and a change to the Go block causes a component reload (Go runs again). A template change that changes which bindings it uses changes the glue too, so it reloads the component.
* So that the script changes even for a Go change that leaves the bindings unchanged, the glue passes a hash of the lowered code of the component's package as an argument to `useGo` (plugin-vue compares scripts by AST, so a comment would not be enough).
* A change to a `.go` file compiles the program again, and the modules that changed go through Vite's HMR to the components importing them, which reload; the `.vue` files whose packages import the file are invalidated too. `addWatchFile` is also registered, so recompilation also happens on a dev server with HMR disabled and with `vite build --watch`.
* Generated modules are invalidated in Vite's module graph only when their content changes, and the new version is loaded via the `?t=` that Vite adds. When an edit to a component changes modules other than its own package's that the page already runs (the program's facts changed), the page reloads: those modules hold the state of the old program.
* For `.astro` files, Astro's own HMR compares the old and new source to update styles alone when only styles changed; gosfc shows it the rewritten source the same way. A `.go` change invalidates the `.astro` files and the `<script lang="go">` modules that use the package.
* The files a program is compiled from are the user's: the `.go` files of the packages `go list -deps` finds with goesm's overlay and tags, the files these embed (`//go:embed`), and `go.mod` and `go.sum`. Files in GOROOT and the module cache do not change and are not watched. The packages of a block that does not compile count too, so that an edit of one of them compiles the block again.
* Vite's HMR takes edits only. A file that is new or was removed, and is part of a package without anything naming it (a `.go` file, or one that a `//go:embed` pattern matches), is taken in `watchChange`: the programs that read the package, and those with errors (the file may be the package they lack), compile again, and the page reloads if a module it loaded changed or an error came or went. A compilation is reused only while the names of the `.go` files of its packages, and those in the directories of the files they embed, are the same, so a build also notices.

## 9. Astro

`@gosfc/astro` only configures `@gosfc/vite`, and `@astrojs/vue` when the project has it installed and has not configured it. A project with Go only in `.astro` files needs neither Vue nor `@astrojs/vue` (`vue` and `@astrojs/vue` are optional peer dependencies). To Astro, a component with a Go block is an ordinary Vue component: without `client:*` it becomes static HTML through Astro's SSR, and with `client:load` it becomes an island that hydrates the same SSR HTML. There is no separate renderer such as Go-native SSR; SSR and the client run the same lowered modules.

### Go in .astro files

An `.astro` file whose frontmatter opens with `---go`, or that contains `<script lang="go">`, is rewritten in the plugin's `load` hook, not in `transform`. Astro's own plugin compiles `.astro` files in its `transform` (also `enforce: "pre"`, and it may run first), and it reads the source for its sub-requests (`?astro&type=script`, styles) through the plugin container's `load`. Rewriting in `load` means Astro only ever sees a TypeScript frontmatter and plain `<script>` elements.

* **Frontmatter.** `compileAstro` passes the Go frontmatter through the same path as a `.vue` block (`gosfc synth`, then `goesm emit-ts -overlay`, with the synthetic package in `_gosfc/<file>_astro` next to the file). synth is told that JavaScript imports are allowed: a spec whose path is a relative or absolute path, `@scope/...`, or contains `:` (`synth.IsJSImport`) is blanked out of the Go file, keeping offsets, and returned as a JS import. The frontmatter is replaced with TypeScript of the same line count, so template positions do not move:

  ```ts
  ---
  import Line from "../features/cart/Line.astro";
  import { GosfcSetup as __gosfc_setup } from "gosfc:goesm/example.com/app/src/pages/_gosfc/go_astro.<hash>.ts";
  import { runGo as __gosfc_run } from "gosfc:astro.js";
  const __gosfc = await __gosfc_run(__gosfc_setup, null, Astro.props);
  const total = __gosfc("total");
  ---
  ```

  `runtime/astro.js` runs the setup once per render and awaits it when it blocks, fills `Props` from `Astro.props` with the rules of the Vue bridge (`runtime/convert.js`), and gets the values converted by the same ABI. Astro renders a template once, so there is no reactivity. The package is imported by its content-addressed id rather than `go:`, because a `go:` import from a module that is not a `.vue` file compiles the package without the overlay.

  synth is told that the block is a frontmatter (`astro`). When the block reads the identifier `Astro`, the setup function takes Astro's global as its last parameter (a `js.Value`, which the ABI passes as it is) and declares `Astro := astro.Context{Value: ...}` first (package `astro` of this module); the frontmatter passes `Astro`, and returns the Response `Astro.Respond` left on the global under `Symbol.for("gosfc.response")`. The exports of a page are Go names (`AstroExport`): `func GetStaticPaths` is declared at package level, where goesm exports it, and the frontmatter re-exports it as `getStaticPaths`; `const Prerender` / `const Partial` with a literal become `export const prerender = ...`. Astro reads `prerender` from the file on disk before any plugin runs, so `@gosfc/astro` also sets `route.prerender` in its `astro:route:setup` hook from the Go frontmatter (`goPrerender`).
* **Endpoints and middleware in Go.** The `routes` and `middleware` options of `@gosfc/astro` name Go packages. For each, the integration writes a module to its directory of `.astro/` (`createCodegenDir`) that re-exports the package (`export * from "go:..."`, `getStaticPaths` from `GetStaticPaths`, `onRequest` from `OnRequest`), and gives it to `injectRoute` or `addMiddleware`. Astro reads a route's file, so it is a file rather than a virtual module; the plugin compiles its `go:` import like any other, in the project's Go module.
* **Client scripts.** Each `<script lang="go">` becomes `<script>import "gosfc:astro-script/<n>/<file>.js"</script>`, an ordinary processed script to Astro. The id names the file and the index because Astro builds the client in a Vite environment of its own: loading the id re-reads the `.astro` file, compiles its n-th Go script with the rest of the program, and returns `import { GosfcSetup } from "<id>"; GosfcSetup();`. In the SSR environment Astro does not load scripts, and in the client environment `.astro` modules are not rewritten (Astro replaces them with a stub).
* Vite's dependency scanner reads the `<script>` elements of `.astro` files as TypeScript; for a file with Go it is shown the JavaScript imports of the Go frontmatter and of the other scripts instead.

## 10. Security

* gosfc has no plugin or extension mechanism. Importing a Go dependency never causes it to run inside the compiler.
* The only things executed are `gosfc` and `goesm`, pinned by the tool directive in go.mod and verified by go.sum. goesm runs `go list`, so it inherits the go command's trust boundary as is (environment variables, `go.work`, fetching from GOPROXY).
* Go source is included in source maps' `sourcesContent` and in goesm's panic messages. The maps of a published bundle contain the source.
* Values on the template side are snapshots, so there is no path for the template to modify Go state directly.

## 11. Not yet implemented / open questions

Not yet implemented:

* A way to handle slots from Go.
* `gosfc fmt` (§12), a language server, a VS Code extension.
* Declaring generic functions inside the Go block (they must go in a Go package).
* Reflecting in the template changes to plain Go variables (not `vue.Ref`s) that happen other than through calls via bindings, such as from goroutines or timers.
* `v-model` on a plain Go variable (it works on a `vue.Ref`).

Open questions:

* HMR for `.go` files reloads the components that depend on them. Swapping in a package's module on its own is not done.
* The first HMR right after the dev server starts causes a reload even for a template-only change. This is because plugin-vue reads the raw `.vue` from disk during the first transform and stores it in its HMR cache; from the second time on it works as described in §8. Wrapping `parse` through plugin-vue's `compiler` option would fix this, but it means modifying plugin-vue's configuration, so it is on hold.
* Replacing the HMR context's `read()` relies on Vite passing the same context between plugins in `handleHotUpdate`. If plugin-vue offers an official entry point for inserting "script preprocessing", this should move there.
* Resolving the `go:` specifier in Vite is handled in gosfc's plugin. If this is considered part of goesm's responsibility for ESM integration, it would be natural to move it to the goesm side, in a form such as `@goesm/vite`.
* goesm is started once per component, and dependent packages are lowered every time. There is no speedup through caching or a resident process yet.

## 12. Formatter and editor integration plan

* **formatter**: `gofmt`-equivalent formatting uses `go/format`. `go/format.Source` can also format "a list of declarations" or "a list of statements", so the Go block alone can be formatted by using the top-level split from `internal/synth` to pass the import group, declarations, and statements through `go/format` separately and rejoining them with the original blank lines. `gosfc fmt` will only write that back to the corresponding range of the `.vue` file, leaving the template / style to Prettier or Vue Language Tools.
* **language server**: from the Go block in a `.vue` file, the synthetic Go used here becomes a virtual Go document as is and is passed to gopls as an overlay (gopls also uses go/packages overlays). Because of the `//line` directives, gopls diagnostics and positions can be mapped back to `.vue` coordinates. Completion, hover, definition, references, rename, code actions, and import completion will simply relay those from gopls; gosfc will not build its own Go completion. The template / style stay the responsibility of Vue Language Tools, so `.vue` files are shared between two language servers. The VS Code extension will be a thin LSP client.
* **template ↔ Go**: the correspondence between template identifiers and Go bindings appears both in the glue (`const total = __gosfc.binding("total")`) and in the synthetic Go's lookup (`case "total": return total`). If Vue Language Tools can follow `total` in the glue, connecting that position to gopls's definition via the synthetic Go makes definition / rename work in both directions. This bridge exists only as a design so far.

## 13. Types for vue-tsc and editors

vue-tsc and the Vue editor extension generate TypeScript from a `<script setup>` in TypeScript or JavaScript only; for a Go block they generate nothing, and a TypeScript component that imports the component fails with TS2306 ("is not a module"). `@gosfc/vite/vue-language-plugin` (`packages/vite/src/language.js`) is a plugin of `@vue/language-core`, named in `vueCompilerOptions.plugins` of `tsconfig.json`. It is two plugins:

* Before the language tools parse a `.vue` file (`parseSFC2`, `order: -1`), it parses a file with a Go block with `@vue/compiler-sfc` and replaces the block's content with a `<script setup lang="ts">` that stands for it, its view:

  ```ts
  type __gosfc_In = [typeof import("go:example.com/app/src/_gosfc/rating_vue")] extends [{ GosfcSetup(props: infer P): any }] ? P : unknown;
  type __gosfc_Prop<K extends string> = __gosfc_In extends { [k in K]?: infer T } ? T : any;
  type __gosfc_Fields = { "label": __gosfc_Prop<"Label">; "max": __gosfc_Prop<"Max"> };
  type __gosfc_Optional<K extends keyof __gosfc_Fields> = K extends "max" ? true : null extends __gosfc_Fields[K] ? true : [__gosfc_Fields[K]] extends [boolean] ? true : false;
  defineProps<{ [K in keyof __gosfc_Fields as __gosfc_Optional<K> extends true ? K : never]?: __gosfc_Fields[K] } & { [K in keyof __gosfc_Fields as __gosfc_Optional<K> extends true ? never : K]: __gosfc_Fields[K] }>();
  defineEmits<{ "rated": any[] }>();
  let props!: any;
  let Rate!: any;
  ```

  The language tools then generate the component, and check its template against the bindings, as for a TypeScript component.
* After they generated their TypeScript (`resolveEmbeddedCode`, `order: 1`), it removes the mappings of the code generated from the view, so that none of it maps to the Go code: its errors are dropped, and hovers and formatting do not reach the Go block.

What the view needs of the block, gosfc synth reports (§4): the bindings, `propKeys`, and `emits`, the constant strings passed to a variable assigned `vue.Emitter()` or to `vue.Emitter()` itself (which names mean them follows from Go's scopes, so synth reads them from the synthetic file with go/types, without its imports). The language tools are synchronous, so the plugin runs `go tool gosfc synth` with `execFileSync`; without it, the props are `any` and the bindings are the names the template reads (`templateNames`). The prop names are the ones the glue declares (`propFields`). The types of the props are goesm's: the setup function takes Props, so the declaration file goesm writes for the block's package (`emit-ts -dts`) has the fields' JavaScript types, and the types file of the `go:` imports (`types.js`) declares the package of each `.vue` file's block under the `go:` specifier the glue imports it by. Until the Go has been compiled, the module is the placeholder's `any` (or unresolved, whose error the unmapped view drops), and so are the props. gosfc maps no Go type to TypeScript itself.

`astro check` reads `.vue` files through `@astrojs/vue`, which finds the props in a `defineProps` of the script (a Go component's are `Record<string, any>`), and does not check `.vue` files; it has no plugins, and reads a Go frontmatter as TypeScript.
