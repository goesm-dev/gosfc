# gosfc

English | [日本語](README.ja.md)

[![Status: PoC](https://img.shields.io/badge/status-PoC-orange)](ARCHITECTURE.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Go 1.27](https://img.shields.io/badge/Go-1.27-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![Vite 8](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![Astro 7](https://img.shields.io/badge/Astro-7-BC52EE?logo=astro&logoColor=white)](https://astro.build/)
[![goesm](https://img.shields.io/badge/compiled%20by-goesm-00ADD8)](https://github.com/goesm-dev/goesm)

An integration layer for using real Go in the `<script setup>` of Vue Single File Components, and in the frontmatter and `<script>` of `.astro` files.

```vue
<template>
  <div>
    Total: {{ total }}
  </div>
</template>

<script setup lang="go">
import cart "example.com/app/src/features/cart/pkg"

items := []cart.Item{
	{
		Price:    100,
		Quantity: 2,
	},
}

total := cart.Total(items)
</script>
```

`.go` files are ordinary Go packages, and imports are ordinary Go imports. Go compilation is handled by [goesm](https://github.com/goesm-dev/goesm), SFCs and templates by the Vue tooling, `.astro` templates by Astro, builds by Vite, and pages and SSR by Astro. See [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

**Status: PoC.** What is not implemented yet is listed in ARCHITECTURE.md, section 11 ("Not yet implemented / open questions").

## Usage (Astro)

1. Add goesm and gosfc to your Go module as tools. Their versions are pinned by go.mod / go.sum. gosfc needs goesm v0.0.1-beta.3 or later.

   ```sh
   go get -tool github.com/goesm-dev/goesm/cmd/goesm@<version>
   go get -tool github.com/goesm-dev/gosfc/cmd/gosfc@<version>
   ```

2. Install the integration from npm (`bun add @gosfc/astro`, `pnpm add @gosfc/astro` or `npm install @gosfc/astro`). For plain Vite + Vue projects, install `@gosfc/vite` instead.

3. Add the integration to Astro. When the project has `@astrojs/vue` installed, it is added if it is not already there. A project with Go only in `.astro` files needs neither Vue nor `@astrojs/vue`; [examples/astro-go](examples/astro-go) is one.

   ```js
   // astro.config.mjs
   import { defineConfig } from "astro/config";
   import gosfc from "@gosfc/astro";

   export default defineConfig({
     integrations: [gosfc()],
   });
   ```

4. Use `<script setup lang="go">` in your `.vue` files.

   ```astro
   ---
   import Summary from "../features/cart/Summary.vue";
   ---

   <Summary />
   ```

   An `.astro` file can also be written in Go: see [Go in .astro files](#go-in-astro-files).

To use gosfc with Vite alone, put `@gosfc/vite` before `@vitejs/plugin-vue`.

```js
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";

export default { plugins: [gosfc(), vue()] };
```

Components using `lang="ts"` or a plain `<script setup>` keep working alongside them. gosfc only touches components with `lang="go"`.

## Writing the Go block

* Like Vue's `<script setup>`, the top level runs once, top to bottom, per component instance. You can write `x := ...`, `var`, `const`, `type`, and `func F() {...}`.
* Top-level variables, constants, and functions are available in the template. When the template calls a Go function (for example `@click="Increment"`), the rendered output follows the Go values. Values and the arguments and results of calls are converted as for goesm's [exported functions](https://github.com/goesm-dev/goesm/blob/main/docs/js-exports.md): strings, slices as arrays, structs as plain objects. A pointer to a struct type with methods, which goesm hands to JavaScript as the Go object itself, is shown to the template as a plain object of its fields, named by their `js` or `json` tags (`{{ Get().x }}`), whose methods are callable (`@click="acct.Deposit(5)"`). Passed back to Go, as an argument of a Go function or as a prop of a child component written in Go (`<Teller :acct="acct" />` with an `Acct *bank.Account` field), also inside a slice or a struct, it is the same Go object again.
* A name the template reads must be declared: a top-level name of the block, a prop, a variable of the template itself (`v-for`, `v-slot`, `$event`), a global Vue allows in templates (`Math`, `Date`, ...), a `$` property of the component (`$attrs`, `$slots`, global properties such as `$t`), or a top-level name of a plain `<script>`. Any other name (`<div v-if="missing">`) is a compile-time error at its position in the template, where Vue would read `undefined`. (A plain `<script>` with an `export default` may declare names through its options, so its component is not checked.) As in Vue, a name of the block comes before a prop of the same name, which stays readable as `props.name`, but not before one of these globals: a function `Date` of the block that the template reads is a compile-time error, where Vue would call JavaScript's.
* The setup, the Go functions the template calls while it renders (`{{ Total() }}`, `:title="Name()"`, `v-if="Ready()"`) and the getters of `vue.NewComputed` must not block: Vue cannot wait for any of them. A block that waits there (`time.Sleep`, a channel, a mutex, an imported Promise, or a call to a function that does) is a compile-time error naming the calls that block. With goesm after v0.0.1-beta.9, the chain goes down to what waits, also through interface methods and function values, naming a method or function that blocks among those such a call may reach. A Computed's getter is checked in the block and in the Go packages it imports; one that reaches `vue.NewComputed` through a function value (a parameter, a field) makes the Computed's `Get` panic instead. Run what blocks in a goroutine and keep its result in a `vue.Ref`; event handlers may block.
* `import` takes Go packages only; the Go frontmatter of an `.astro` file can also import JavaScript modules, as described below. In a Vue component, Vue components, TypeScript and JavaScript come in through goesm's [`//goesm:import`](https://github.com/goesm-dev/goesm/blob/main/docs/js-imports.md) directive, before a `var` (a component, a class, any value) or a function without a body (a function, called with automatic conversion of its arguments and result). Both are template bindings like the block's other names. They are declared at package level, so their types may use imported and built-in types and the types the block declares.

  ```vue
  <template>
    <p>{{ formatPrice(12800) }} <Badge label="new" /></p>
  </template>

  <script setup lang="go">
  import "syscall/js"

  //goesm:import "./Badge.vue"
  var Badge js.Value

  //goesm:import "./format.ts" formatPrice
  func formatPrice(yen int) string
  </script>
  ```
* `type` and `const` declarations, and methods (`func (t Tag) Label() string`), are declared at the package level of the block's package: `Props` and the methods can use the block's types, and a method sees the package's names (imports, types, constants), not the variables of the setup. Put generic functions in a Go package.
* To receive props, declare `type Props struct {...}`; the block then has a `props` variable of that type. Field `Route` is read from the attribute `route` (or the name in the field's `js` or `json` tag, or its kebab-case form), converted to the field's type: strings, bools and numbers, and structs, slices, pointers (`null` is nil) and functions as goesm's ABI converts them. A field's `default:"..."` tag fills a prop the parent leaves out. The fields are declared as typed Vue props: a `bool` field is a `Boolean` prop (`<Dialog open />` is true, a missing attribute false), and a field with a `default` tag has that default, also for the template and `$props`. When the parent passes new props, `props` is replaced and the template reads it again (`{{ props.Title }}`). The fields are declared as Vue props, so other attributes (`class`, `style`, listeners) fall through to the root element as usual.

  ```vue
  <script setup lang="go">
  import "strings"

  type Props struct {
  	Title string
  }

  heading := strings.ToUpper(props.Title)
  </script>
  ```

## Reactivity: the vue package

Go variables are invisible to Vue: the template reads them again only after one of its own Go calls (an event handler). State that changes on its own (a timer, a goroutine, another component) goes in a `vue.Ref` of the package `github.com/goesm-dev/gosfc/vue`:

```vue
<template>
  <p>{{ seconds }} s ({{ Label() }})</p>
  <input v-model="name" />
  <canvas ref="canvas"></canvas>
</template>

<script setup lang="go">
import (
	"syscall/js"
	"time"

	"github.com/goesm-dev/gosfc/vue"
)

seconds := vue.NewRef(0)
name := vue.NewRef("")
canvas := vue.NewRef(js.Null())
emit := vue.Emitter()

func Label() string { return "hello " + name.Get() }

vue.OnMounted(func() {
	go func() {
		for range time.Tick(time.Second) {
			seconds.Set(seconds.Get() + 1)
		}
	}()
})
vue.Watch(func() int { return seconds.Get() }, func(n int) { emit("tick", n) })
</script>
```

* A Ref bound in the template reads as its value and is followed whoever sets it, from any package: Refs can live in a Go package and be shared by components. The Go of all the components (and the packages JavaScript imports with `go:`) is one goesm program, as the packages of a Go binary are, so a package's variables are one set for the whole app: one in the browser and one on the server, which run separately. The browser's program leaves out the Go that runs only on the server (the Go frontmatter of `.astro` files, and the `go:` imports of their TypeScript frontmatter and, with `@gosfc/astro`, of endpoints, middleware and actions), so that what that Go uses does not grow the browser's bundle. With a goesm after v0.0.1-beta.9, a build for the browser also divides the packages between the components that use each of their declarations, so that a page does not load what only other pages use of a package they share. `v-model` and `ref="..."` write it with `Set`. A function ref (`:ref="(el) => SetEl(el)"`) may call Go: Vue calls it while it patches the page, so the call does not render the component again; keep what the template should show of it in a `vue.Ref`.
* A Go function called from the template is re-run when a Ref it read changes.
* `vue.NewComputed` derives a cached value; `vue.Watch` and `vue.WatchEffect` run side effects, and also re-run when the component's props change. `vue.Flush("post")` runs a watcher after Vue updated the page, `vue.Flush("sync")` at once within each `Set` (`vue.Watch(src, cb, vue.Flush("post"))`); the default is `"pre"`, as in Vue. `Watch` takes a source of any type: values are compared with `==`, `js.Value`s with `Equal`, and values that cannot be compared (slices, maps, functions) are always new; a `Ref`'s `Set` compares the same way.
* `vue.Expose("Focus", Focus)` adds a property to what a parent reaches through a template ref, as `defineExpose` does: a function is callable (and renders the component again like an event handler), a `Ref` or `Computed` reads as its current value, and other values are converted when read, as goesm converts the values Go passes to JavaScript. A component that exposes nothing is closed, as a `<script setup>` is. vue-tsc sees the exposed names, typed `any`.
* `vue.OnMounted`, `OnBeforeUnmount`, `OnUnmounted`, `vue.Emitter` and `vue.Expose` belong to the component being set up: call them from the top level of the block. The events a block emits are declared as `defineEmits` declares them, so a parent's `@click` on a component that emits `click` is called for that event only, not also for the clicks of the root element: these are the names passed to the function `vue.Emitter()` returns as string literals or constants of the block (`const Closed = "closed"`). Declare an event emitted under another name in the `emits` option of a plain `<script>` next to the Go block (`export default { emits: ["closed"] }`, with all the events: it replaces the declaration of gosfc); in development Vue warns about an event that is not declared. `emit("update:modelValue", v)` with a `ModelValue` prop makes the component work with `v-model`.
* Outside a goesm build (`go test`), Refs and Computeds hold and compute values, and watchers and hooks never run.
* gosfc needs goesm v0.0.1-beta.6 or newer: handles inside an `any` have their methods, several packages build as one program, and a component's function variables (`update := func() {...}`) do not make its setup async because some other function value of the app blocks.

## Go in .astro files

A frontmatter fence that opens with `---go` instead of `---` holds Go. It follows the rules of a Go block of a `.vue` file: the top level runs once per render (at build time, or per request with SSR), and its top-level variables, constants and functions are available in the template.

```astro
---go
import (
	"strconv"

	cart "example.com/app/src/features/cart/pkg"
	Line "../features/cart/Line.astro"
	Summary "../features/cart/Summary.vue"
)

items := []cart.Item{
	{Price: 120, Quantity: 3},
	{Price: 80, Quantity: 1},
}
total := cart.Total(items)

func Yen(n int) string {
	return "¥" + strconv.Itoa(n)
}
---

<Line label="Apples" price={120} quantity={3} />
<p>Total: {Yen(total)} ({items.length} items)</p>
<Summary />
```

* JavaScript modules (components, styles, npm packages) are imported with Go import syntax. `import Card "./Card.vue"` means `import Card from "./Card.vue"`, and `import _ "./global.css"` is a side-effect import. An import path is JavaScript when it starts with `./`, `../`, `/` or `@`, or contains `:` (such as `astro:assets`); any other path is a Go package.
* `type Props struct {...}` receives `Astro.props`, with the same field names as the props of a `.vue` block (`Label` is read from `label`).
* Values reach the template converted for JavaScript (strings, slices as arrays, structs as objects), and the template can call Go functions.
* If the Go code blocks (channels, `time.Sleep`, ...), the frontmatter waits for it.
* Named exports of JavaScript modules come in through goesm's [`//goesm:import`](https://github.com/goesm-dev/goesm/blob/main/docs/js-imports.md), as in a Vue component: `//goesm:import "astro:content" getCollection await` before `func getCollection(name string) (js.Value, error)`, or before a `var` for a value or a component: after `//goesm:import "astro:transitions" ClientRouter` and `var ClientRouter js.Value`, the template can use `<ClientRouter />`.
* `Astro` is Astro's global, an `astro.Context` of the package `github.com/goesm-dev/gosfc/astro`: the `js.Value` of the global, with typed accessors `Param("slug")`, `Params()`, `URL()` (a `*url.URL`), `Site()`, `Props()`, `Request()`, `Locals()` and `Cookies()`. `Astro.Respond(Astro.Redirect("/login", 302))` makes the page answer with that Response instead of its template, as `return Astro.redirect(...)` does (the frontmatter still runs to its end).
* The page's exports are declared by their Go names. `func GetStaticPaths() []astro.StaticPath` is `getStaticPaths`: it is declared at package level (Astro calls it outside any render, so it does not see the frontmatter's variables), and each `astro.StaticPath` has the route's `Params` and the page's `Props`, which `type Props struct` reads. `const Prerender = false` and `const Partial = true` are `prerender` and `partial`, with a literal `true` or `false`.

```astro
---go
// src/pages/posts/[slug].astro
import (
	"strings"

	"github.com/goesm-dev/gosfc/astro"
)

func GetStaticPaths() []astro.StaticPath {
	return []astro.StaticPath{{Params: map[string]string{"slug": "hello-world"}}}
}

title := strings.ReplaceAll(Astro.Param("slug"), "-", " ")
---

<h1>{title}</h1>
```

A `<script lang="go">` in the template is Go that runs in the browser once per page, like Astro's processed `<script>`: Astro bundles it, and a component used several times includes it once. The template does not see its top-level names; use `syscall/js` to work with the DOM.

```astro
<button id="counter">0</button>

<script lang="go">
import (
	"strconv"
	"syscall/js"
)

count := 0
button := js.Global().Get("document").Call("getElementById", "counter")
button.Call("addEventListener", "click", js.FuncOf(func(this js.Value, args []js.Value) any {
	count++
	button.Set("textContent", strconv.Itoa(count))
	return nil
}))
</script>
```

Endpoints and middleware can be Go packages too, without a TypeScript file: name them in the options of `@gosfc/astro`.

```js
// astro.config.mjs
gosfc({
  routes: { "/api/[id].json": "example.com/app/src/api" }, // or { package: "...", prerender: false }
  middleware: "example.com/app/src/server",                // or a list
});
```

* A route's package exports the methods of the endpoint as Go functions (`func GET(ctx js.Value) (js.Value, error)` returns a `Response`), and `GetStaticPaths` for a dynamic route that is prerendered.
* A middleware package exports `func OnRequest(ctx, next js.Value) (js.Value, error)`, which runs before the middleware of `src/middleware`. `promise.Await(next.Invoke())` (goesm's package `github.com/goesm-dev/goesm/promise`) waits for the rest of the chain.
* `astro.Context{Value: ctx}` gives the context the accessors of `Astro`. [examples/astro-go](examples/astro-go) has a page, an endpoint and a middleware in Go.
* `@gosfc/astro` writes a module that re-exports each package to `.astro/integrations/_gosfc_astro/`, and gives it to Astro (`injectRoute`, `addMiddleware`).

Limitations:

* `<script lang="go">` takes no other attributes (`is:inline`, `define:vars`, ...).

## Importing Go from JavaScript

A `.js`, `.ts` or `.astro` module inside a Go module, or the TypeScript or JavaScript `<script>` of a `.vue` file, can import a Go package directly with a `go:` specifier. gosfc compiles the package with goesm in the Go module of the importing file, and Vite bundles it like any other module. The API is goesm's [JS calling ABI](https://github.com/goesm-dev/goesm/blob/main/docs/js-exports.md): the exported functions take and return plain JavaScript values (strings, arrays, objects).

```astro
---
// src/pages/[slug].astro
import { Slugs } from "go:example.com/app/content";

export function getStaticPaths() {
  return Slugs().map((slug) => ({ params: { slug } }));
}
---
```

A Go function returns its results to JavaScript directly, or a Promise of them when goesm finds that it may block: it waits on a channel, a mutex, `time.Sleep` or an imported Promise, or calls a function that does, including through an interface method or a function value of which some implementation in the program blocks. The server's program is the Go of every frontmatter, endpoint and middleware, so a function value that blocks in one of them makes the calls through values of its type async in all of them.

A build compiles the Go of the files in Vite's root, and of what these import, before Vite reads the first module. Go that it finds later, such as a component outside the root that only `import.meta.glob` names, is an error if the modules Vite has read would be compiled differently with it. Name such files in the plugin's options, `gosfc({ entries: () => [file] })`, with their absolute paths.

TypeScript sees the types of these imports. With goesm v0.0.1-beta.8 or later, gosfc declares each package JavaScript imports with `go:` as a module, from the declaration file of its exports that goesm writes (`goesm emit-ts -dts`):

```ts
declare module "go:example.com/app/content" {
  export function Slugs(): Array<string>;
}
```

In Astro, `@gosfc/astro` writes the declarations to `.astro/integrations/_gosfc_astro/go-imports.d.ts`, which `.astro/types.d.ts` references, so `astro check` and editors see them. `astro sync`, and so `astro check`, compiles the Go to write them; `astro dev` and `astro build` rewrite them when they compile. With Vite alone, `@gosfc/vite` writes them to `gosfc.d.ts` in Vite's root, which the `include` of the project's `tsconfig.json` must cover; `gosfc({ dts: "src/gosfc.d.ts" })` picks another file and `gosfc({ dts: false })` none. Until the Go has been compiled once, the file declares every `go:` import as `any`.

The file also declares the package of the Go block of each `.vue` file, where the Vue language plugin reads the types of the component's props (next section).

## Type-checking with vue-tsc

vue-tsc and the Vue editor extension generate TypeScript from a `<script setup>` in TypeScript or JavaScript only. For a Go component they generate nothing, so a TypeScript component that imports it fails with `TS2306: File '.../Rating.vue' is not a module`. `@gosfc/vite` has a plugin for the Vue language tools that shows them a TypeScript view of each Go block. Name it in `tsconfig.json`:

```jsonc
{
  "vueCompilerOptions": {
    "plugins": ["@gosfc/vite/vue-language-plugin"] // in Astro: "@gosfc/astro/vue-language-plugin"
  }
}
```

A Go component is then a component to TypeScript, so a project can move a leaf component to Go and keep the TypeScript components that use it:

```vue
<!-- Rating.vue -->
<template>
  <button @click="Rate">{{ props.Label }}</button>
</template>

<script setup lang="go">
import "github.com/goesm-dev/gosfc/vue"

type Props struct {
	Label string
	Max   int `default:"5"`
}

emit := vue.Emitter()

func Rate() {
	emit("rated", props.Max)
}
</script>
```

```vue
<!-- Review.vue -->
<template>
  <Rating label="Quality" :max="3" @rated="onRated" />
</template>

<script setup lang="ts">
import Rating from "./Rating.vue";

function onRated(stars: number) {
  console.log(stars);
}
</script>
```

* The props are the fields of `type Props struct`, under the names the component declares them by (`label`, `max`, and `noteText` for a field tagged `json:"note-text"`). A prop is optional when its field has a `default` tag, has `omitempty` in its `js` or `json` tag, or has a type that holds nil (a pointer, slice, map, function or interface: `null`) or is a `bool`; the other props are required (`<Rating max="3" />` without `label` is `error TS2345`). Their types are the ones goesm gives the fields (`<Rating :max="'three'" />` is `error TS2322: Type 'string' is not assignable to type 'number'`), read from the types file of the previous section, so that file must be in the TypeScript project. Until the Go has been compiled once (a dev server, a build, `astro sync` or `astro check`), the props are `any`.
* The events are the names the block passes to the function `vue.Emitter()` returns, as string literals or constants of the block, with arguments of type `any`.
* The template of a Go component reads the bindings of its Go block, typed `any`. A name the block does not declare is an error.

The plugin reads a Go block with `go tool gosfc synth`, as the Vite plugin does; it compiles no Go. Without the go command or the gosfc tool, it warns once and types the props and bindings of Go components as `any`. The view maps to nothing in the `.vue` file, so errors, hovers and formatting never land on the Go code (editor support for Go is gopls's, see ARCHITECTURE.md §12).

`astro check` leaves `.vue` files to vue-tsc: an `.astro` file importing a Go component (`.vue` or `.astro`) is checked as usual, and Astro types the props of a Go `.vue` component as `Record<string, any>`. It reads a Go frontmatter as TypeScript, so leave the `.astro` files with Go out of the `include` of `tsconfig.json` (with `exclude`); the files that import them are still checked. [examples/astro](examples/astro) runs `astro check && vue-tsc --noEmit` this way (`pnpm check`).

`@gosfc/vite` and `@gosfc/astro` ship their own types, so a `vite.config.ts` or an `astro.config.mjs` that imports them type-checks its options.

Limitations:

* An event the block emits through another function or package, or under a name that is neither a string literal nor a constant of the block, is not declared. vue-tsc reports an undeclared event only with `checkUnknownEvents`.
* The fields of an embedded struct in Props are Vue props at run time, but the types vue-tsc checks do not declare them.

## Benchmark

The same components written with `<script setup lang="go">` and with `<script setup lang="ts">` ([bench/](bench)), built with Vite 8 and `@vitejs/plugin-vue`. The Go side adds `@gosfc/vite` in front; nothing else differs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="bench/results-dark.svg">
  <img alt="Bar chart of the benchmark: gosfc vs. Vue for client build time, client JS size and SSR render time (numbers in the table below)" src="bench/results-light.svg">
</picture>

| | gosfc (`lang="go"`) | Vue (`lang="ts"`) | ratio |
|---|---:|---:|---:|
| Client build time | 196 ms | 130 ms | 1.51x |
| Client JS (minified) | 68.2 KiB | 59.8 KiB | 1.14x |
| Client JS (gzip) | 26.4 KiB | 23.3 KiB | 1.13x |
| SSR render, small component | 13.8 µs | 12.9 µs | 1.07x |
| SSR render, 1,000,000 items | 104.9 ms | 95.8 ms | 1.09x |

* **Client build time**: `vite build` of a page with a counter and a cart summary. Median of 9 builds, alternating which side builds first, after one warm-up build per side, so the goesm binary and the go command's build cache are warm, as in an edit-and-rebuild loop.
* **Client JS**: every JS file of that build, Vue runtime included. The difference (+8.4 KiB, +3.1 KiB gzip) is goesm's runtime and the code that keeps Go semantics.
* **SSR render**: `renderToString` with the production SSR build, both sides rendering the same HTML. Each side and component is measured in its own fresh Node process, 5 times with the order alternating, and the table shows the median. "small component" is a cart summary of 3 items; "1,000,000 items" builds and sums 1,000,000 items in the component's setup, which on both sides is mostly allocation. The small gap there is presumably the code goesm generates to keep Go semantics (for example, `range` copies each struct value); it has not been profiled.

Measured with `pnpm bench` on 2026-10-04 with the `mise.toml` versions (Node.js 26.10.0, Go 1.27.1) and goesm 20dbf1d, on a 4 vCPU Intel Xeon 2.80GHz cloud VM. Sizes are exact; timings move between runs on that machine (over 6 runs the ratios ranged from 1.51x to 1.73x for the build, 1.02x to 1.26x for the small component and 1.09x to 1.20x for 1,000,000 items).

## Development

Go, Node.js, and pnpm are pinned to the versions in `mise.toml` with [mise](https://mise.jdx.dev/).

```sh
mise install
pnpm install
pnpm test                      # go test ./... and tests/*.test.mjs
pnpm bench                     # bench/run.mjs: prints the Benchmark table, rewrites bench/results-*.svg
pnpm bench:ui                  # bench/ui.mjs: first render, updates and heap of a screen in Chromium
cd examples/astro && pnpm build   # dist/index.html contains 「合計: 200」, dist/go/index.html is src/pages/go.astro
cd examples/astro && pnpm dev
```

The browser HMR test uses Chromium at `/opt/pw-browsers/chromium` (or the `CHROMIUM` environment variable) and is skipped if it is not found.

## Contributing / License

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute and for the design principles. gosfc is released under the [MIT License](LICENSE).
