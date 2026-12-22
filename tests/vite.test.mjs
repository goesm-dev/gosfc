// @gosfc/vite inside plain Vite + @vitejs/plugin-vue: production build with
// source maps and SSR in the dev server. (HMR: hmr.test.mjs.)
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { build, createServer } from "vite";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";

const root = fileURLToPath(new URL("./fixtures/app/", import.meta.url));
const src = (f) => path.join(root, "src", f);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const restore = new Map();
function edit(file, from, to) {
  if (!restore.has(file)) restore.set(file, readFileSync(file, "utf8"));
  const before = readFileSync(file, "utf8");
  assert.ok(before.includes(from), `${from} not in ${file}`);
  writeFileSync(file, before.replace(from, to));
}
async function restoreAll() {
  if (!restore.size) return;
  for (const [f, c] of restore) writeFileSync(f, c);
  restore.clear();
  await sleep(1000); // let file watchers of the next server settle
}
after(restoreAll);

const plugins = () => [gosfc(), vue()];

/** Position (line 1-based, column 0-based) of the first occurrence of s. */
function find(code, s) {
  const i = code.indexOf(s);
  assert.ok(i >= 0, `${s} not found in output`);
  const before = code.slice(0, i);
  return { line: before.split("\n").length, column: i - before.lastIndexOf("\n") - 1 };
}

test("production build: source maps lead from the bundle back to .vue and .go", async () => {
  const outDir = path.join(root, "dist");
  rmSync(outDir, { recursive: true, force: true });
  await build({ root, configFile: false, logLevel: "silent", plugins: plugins(), build: { outDir, minify: false, sourcemap: true } });
  const assets = path.join(outDir, "assets");
  const js = (await import("node:fs")).readdirSync(assets).find((f) => f.endsWith(".js"));
  const code = readFileSync(path.join(assets, js), "utf8");
  const map = new TraceMap(readFileSync(path.join(assets, js + ".map"), "utf8"));

  const call = originalPositionFor(map, find(code, "= Total(")); // items is inlined once only Total reads it
  assert.ok(call.source.endsWith("src/Summary.vue"), call.source);
  assert.equal(call.line, 17); // total := cart.Total(items)

  const mul = originalPositionFor(map, find(code, "Price * ")); // item.Price, or item$Price when goesm keeps the fields in locals
  assert.ok(mul.source.endsWith("src/cart/pkg/price.go"), mul.source);
  assert.equal(mul.line, 7); // total += item.Price * item.Quantity
  rmSync(outDir, { recursive: true, force: true });
});

test("dev server: SSR renders Go bindings and picks up edits without a restart", async (t) => {
  t.after(restoreAll);
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const render = async (file) => {
    const mod = await server.ssrLoadModule(file);
    return renderToString(createSSRApp(mod.default));
  };
  assert.match(await render("/src/Summary.vue"), /合計: 200/);
  assert.match(await render("/src/Hello.vue"), /Hello from TypeScript/);

  edit(src("Summary.vue"), "Quantity: 2,", "Quantity: 3,");
  let html;
  for (let i = 0; i < 50 && !/合計: 300/.test(html ?? ""); i++) {
    await sleep(200);
    html = await render("/src/Summary.vue");
  }
  assert.match(html, /合計: 300/);

  edit(src("cart/pkg/price.go"), "item.Price * item.Quantity", "item.Price * item.Quantity * 2");
  for (let i = 0; i < 50 && !/合計: 600/.test(html); i++) {
    await sleep(200);
    html = await render("/src/Summary.vue");
  }
  assert.match(html, /合計: 600/);
});

test("dev server: a .vue id with another query, such as Astro's ?astro-retry=, is compiled", async (t) => {
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  // plugin-vue compiles such an id as the main module and serves its
  // blocks from that compilation: the Go block is replaced first, or the
  // script block is the Go source.
  const r = await server.transformRequest("/src/Summary.vue?astro-retry=1");
  assert.match(r.code, /GosfcSetup/);
  assert.doesNotMatch(r.code, /lang\.go/);
  const mod = await server.ssrLoadModule("/src/Summary.vue?astro-retry=2");
  assert.match(await renderToString(createSSRApp(mod.default)), /合計: 200/);
});

test("Props: attributes reach the Go block as a typed struct", async (t) => {
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const { default: Greeting } = await server.ssrLoadModule("/src/Greeting.vue");
  const render = (attrs) => renderToString(createSSRApp({ render: () => h(Greeting, attrs) }));
  assert.equal(await render({ name: "Go", times: 2, "html-note": "!" }), '<p class="greet">hi Go hi Go !</p>');
  assert.equal(await render({ name: "ゴー", times: "1", loud: "" }), '<p class="greet">HI ゴー </p>');
  assert.equal(await render({}), '<p class="greet"></p>');

  // A field with a js tag is the prop of that name, declared like the others
  // (it does not fall through to the root element).
  const { default: Rating } = await server.ssrLoadModule("/src/typed/Rating.vue");
  const html = await renderToString(createSSRApp({ render: () => h(Rating, { label: "Q", max: 2, tags: ["a", "b"], noteText: "ok", itemId: 7 }) }));
  assert.equal(html, '<button class="rating">Q: ** (2) ok #7</button>');
});

test("the template calls Go functions with structs and slices", async (t) => {
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const { default: Receipt } = await server.ssrLoadModule("/src/Receipt.vue");
  assert.equal(await renderToString(createSSRApp(Receipt)), "<p>3 × 120 / 200</p>");
});

test("//goesm:import: the Go block uses a Vue component and a TypeScript function", async (t) => {
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const want = '<p>¥12,800 <span class="badge">新着</span> ¥500</p>';
  const { default: Shop } = await server.ssrLoadModule("/src/Shop.vue");
  assert.equal(await renderToString(createSSRApp(Shop)), want);

  // Production: the component and the function are bundled with the rest.
  const outDir = path.join(root, "dist-shop");
  rmSync(outDir, { recursive: true, force: true });
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await build({ root, configFile: false, logLevel: "silent", plugins: plugins(), build: { outDir, ssr: true, rollupOptions: { input: src("Shop.vue") } } });
  const built = await import(pathToFileURL(path.join(outDir, "Shop.js")).href);
  assert.equal(await renderToString(createSSRApp(built.default)), want);
});

test("//goesm:import: a functional component keeps its props in the template of a Go block", async (t) => {
  // Vue knows the props of a functional component by the function's property.
  const files = {
    "tmpflag.js": 'import { h } from "vue";\n\nexport const Flag = (props) => h("b", typeof props.isNew + " " + props.isNew);\nFlag.props = { isNew: Boolean };\n',
    "TmpFlag.vue": '<template>\n  <p><Flag is-new /></p>\n</template>\n\n<script setup lang="go">\nimport "syscall/js"\n\n//goesm:import "./tmpflag.js" Flag\nvar Flag js.Value\n</script>\n',
  };
  for (const [f, c] of Object.entries(files)) writeFileSync(src(f), c);
  t.after(() => Object.keys(files).forEach((f) => rmSync(src(f), { force: true })));
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const { default: Page } = await server.ssrLoadModule("/src/TmpFlag.vue");
  assert.equal(await renderToString(createSSRApp(Page)), "<p><b>boolean true</b></p>");
});

test("go: imports from JavaScript compile the package in the importer's Go module", async (t) => {
  t.after(restoreAll);
  // Also from the TypeScript of a .vue file.
  const component = src("TmpSum.vue");
  writeFileSync(component, `<template><p>{{ sum }}</p></template>

<script setup lang="ts">
import { Total } from "go:example.com/fixture/src/cart/pkg";

const sum = Total([{ Price: 100, Quantity: 2 }]);
</script>
`);
  t.after(() => rmSync(component));
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  let mod = await server.ssrLoadModule("/src/total.js");
  assert.equal(mod.total([[100, 2], [50, 1]]), 250);
  const sum = async (load) => renderToString(createSSRApp((await load).default));
  assert.match(await sum(server.ssrLoadModule("/src/TmpSum.vue")), /<p>200<\/p>/);

  edit(src("cart/pkg/price.go"), "item.Price * item.Quantity", "item.Price * item.Quantity * 2");
  let got;
  for (let i = 0; i < 50 && got !== 500; i++) {
    await sleep(200);
    mod = await server.ssrLoadModule("/src/total.js");
    got = mod.total([[100, 2], [50, 1]]);
  }
  assert.equal(got, 500);
  assert.match(await sum(server.ssrLoadModule("/src/TmpSum.vue")), /<p>400<\/p>/);
  await restoreAll();

  // Production: the package is bundled like any other module.
  const outDir = path.join(root, "dist-js");
  rmSync(outDir, { recursive: true, force: true });
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: plugins(),
    build: { outDir, ssr: true, rollupOptions: { input: [src("total.js"), component] } },
  });
  const built = await import(pathToFileURL(path.join(outDir, "total.js")).href);
  assert.equal(built.total([[100, 2], [50, 1]]), 250);
  assert.match(await sum(import(pathToFileURL(path.join(outDir, "TmpSum.js")).href)), /<p>200<\/p>/);
});

test("the Go of a Go module is one program: go: imports share a package and its state", async (t) => {
  const outDir = path.join(root, "dist-programs");
  rmSync(outDir, { recursive: true, force: true });
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: plugins(),
    build: { outDir, ssr: true, rollupOptions: { input: src("programs.js") } },
  });
  const built = await import(pathToFileURL(path.join(outDir, "programs.js")).href);
  // asyncuser passes call.Call a func value that blocks, so Call, and Run
  // of syncuser with it, are async in the program.
  assert.equal(await built.runSync(), 1);
  assert.equal(await built.runAsync(), 2);
  assert.equal(built.calls(), 2);
});

test("dev server: a vue.Computed whose getter blocks, passed on as a function value, panics when it is read", async (t) => {
  // The getter reaches vue.NewComputed through a parameter, which the
  // compile-time check of Computeds cannot follow.
  const file = src("TmpComputedValue.vue");
  writeFileSync(file, `<template><p>{{ quick }} {{ slow }}</p></template>

<script setup lang="go">
import (
	"time"

	"github.com/goesm-dev/gosfc/vue"
)

base := vue.NewRef(1)

func derived(f func() int) *vue.Computed[int] { return vue.NewComputed(f) }

quick := derived(func() int { return base.Get() + 1 })
slow := derived(func() int {
	time.Sleep(time.Millisecond)
	return base.Get() * 2
})
</script>
`);
  t.after(() => rmSync(file, { force: true }));
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const mod = await server.ssrLoadModule("/src/TmpComputedValue.vue");
  const err = await renderToString(createSSRApp(mod.default)).then(() => null, (e) => e);
  assert.ok(err, "expected a panic");
  assert.match(String(err.message), /vue: the getter of a Computed blocks, and Vue computes a Computed when it is read, without waiting/);
});

test("dev server: a Go panic's stack trace points at the .vue file", async (t) => {
  const file = src("TmpPanic.vue");
  writeFileSync(file, `<template><div>{{ v }}</div></template>

<script setup lang="go">
var xs []int

v := xs[3]
</script>
`);
  t.after(() => rmSync(file, { force: true }));
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: plugins(), appType: "custom", server: { middlewareMode: true, hmr: false } });
  t.after(() => server.close());
  const mod = await server.ssrLoadModule("/src/TmpPanic.vue");
  const err = await renderToString(createSSRApp(mod.default)).then(() => null, (e) => e);
  assert.ok(err, "expected a panic");
  server.ssrFixStacktrace(err);
  assert.match(String(err.message), /index out of range/);
  assert.match(err.stack, /src\/TmpPanic\.vue:6:\d+/);
});

test("the types of go: imports are written to the dts file", async (t) => {
  const outDir = path.join(root, "dist-types");
  const types = path.join(root, "types", "go.d.ts");
  rmSync(outDir, { recursive: true, force: true });
  rmSync(path.dirname(types), { recursive: true, force: true });
  t.after(() => {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(path.dirname(types), { recursive: true, force: true });
  });
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [gosfc({ dts: "types/go.d.ts" }), vue()],
    build: { outDir, ssr: true, rollupOptions: { input: src("total.js") } },
  });
  if (!existsSync(types)) return t.skip("the pinned goesm writes no declaration files (emit-ts -dts)");
  const dts = readFileSync(types, "utf8");
  assert.match(dts, /^declare module "go:example\.com\/fixture\/src\/cart\/pkg" \{$/m);
  assert.match(dts, /^ {2}export function Total\(/m);
});
