// The PoC end to end: Astro -> @astrojs/vue -> @gosfc/vite -> goesm -> Vite,
// for Vue components with Go and for .astro files with Go.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const example = fileURLToPath(new URL("../examples/astro/", import.meta.url));
// Astro is a dependency of the example, not of the test runner.
const require = createRequire(path.join(example, "package.json"));
const { build, dev } = await import(pathToFileURL(require.resolve("astro")).href);
const chromium = process.env.CHROMIUM ?? "/opt/pw-browsers/chromium";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = path.join(example, "dist");
let built;
/** Builds the example once for the tests that read dist/. */
const buildExample = () =>
  (built ??= (async () => {
    rmSync(outDir, { recursive: true, force: true });
    await build({ root: example, logLevel: "error" });
  })());

const restore = new Map();
function edit(file, from, to) {
  if (!restore.has(file)) restore.set(file, readFileSync(file, "utf8"));
  const before = readFileSync(file, "utf8");
  assert.ok(before.includes(from), `${from} not in ${file}`);
  writeFileSync(file, before.replace(from, to));
}
after(() => {
  for (const [f, c] of restore) writeFileSync(f, c);
});

test("astro build renders Go bindings to HTML through Vue SSR", async () => {
  await buildExample();
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");

  // Summary.vue: <script setup lang="go">, no client:* directive -> static
  // HTML from Astro's SSR, no island.
  assert.match(html, /<div> 合計: 200<\/div>/);
  // Counter.vue: Go block, client:load -> SSR HTML inside an island.
  assert.match(html, /<astro-island[^>]*client="load"[^>]*>.*<span class="count"[^>]*>0<\/span>/s);
  assert.equal(html.match(/<astro-island /g).length, 1);
  // Vue + TypeScript and plain <script setup> components next to them.
  assert.match(html, /Hello from TypeScript/);
  assert.match(html, /Plain script setup/);

  // The island's client bundle maps back to Counter.vue (Vue and Go code).
  const assets = path.join(outDir, "_astro");
  const counter = readdirSync(assets).find((f) => /^Counter\..*\.js$/.test(f));
  const map = JSON.parse(readFileSync(path.join(assets, counter + ".map"), "utf8"));
  assert.ok(map.sources.some((s) => s.endsWith("src/features/counter/Counter.vue")), map.sources.join(", "));
  assert.ok(!map.sources.some((s) => /_gosfc|setup\.go/.test(s)), "generated files leaked into the source map");
});

test("astro build: Go frontmatter bindings, Props and JS imports in .astro files", async () => {
  await buildExample();
  const html = readFileSync(path.join(outDir, "go", "index.html"), "utf8");
  // pages/go.astro: ---go frontmatter, bindings and a Go function in the template.
  assert.match(html, /<title>GO FRONTMATTER<\/title>/);
  assert.match(html, /<p class="total">合計: ¥440 \(2 品目\)<\/p>/);
  // features/cart/Line.astro, imported with Go import syntax: Astro.props reach
  // `type Props struct` (a number expression and string attributes).
  assert.match(html, /<li class="line">りんご: 360<\/li><li class="line">みかん: 80<\/li>/);
  // Summary.vue, imported with Go import syntax, rendered by Vue SSR.
  assert.match(html, /<div> 合計: 200<\/div>/);
  // <script lang="go"> becomes a bundled module script.
  const src = /<script type="module" src="(\/_astro\/[^"]+\.js)"><\/script>/.exec(html)?.[1];
  assert.ok(src, "no module script in go/index.html");
  const js = readFileSync(path.join(outDir, src), "utf8");
  assert.match(js, /go-counter/);
  assert.doesNotMatch(html, /lang="go"|---go|syscall\/js/);
});

test("astro check and vue-tsc: a TypeScript component imports Go components", async (t) => {
  // examples/astro/tsconfig.json names the Vue language plugin of
  // @gosfc/astro and leaves the .astro files with Go out of astro check.
  const file = path.join(example, "src", "features", "cart", "TmpCart.vue");
  writeFileSync(
    file,
    `<template>
  <section><h2>{{ title }}</h2><Summary /><Counter /></section>
</template>

<script setup lang="ts">
import Summary from "./Summary.vue";
import Counter from "../counter/Counter.vue";
const title: string = "Cart";
</script>
`,
  );
  t.after(() => rmSync(file, { force: true }));
  // The integration's options have types (src/index.d.ts of @gosfc/astro).
  const config = path.join(example, "src", "TmpConfig.ts");
  writeFileSync(
    config,
    `import gosfc, { serverOnly } from "@gosfc/astro";
import type { AstroIntegration } from "astro";

export const integration: AstroIntegration = gosfc({ vue: { jsx: false } });
export const off: boolean = serverOnly("/app/src", "/app/src/pages/api.ts");
// @ts-expect-error vue takes the options of @astrojs/vue, or false
gosfc({ vue: true });
`,
  );
  t.after(() => rmSync(config, { force: true }));
  const bin = (name) => path.join(example, "node_modules", ".bin", name);
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { cwd: example }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
    });
  // astro check runs astro sync, which writes the types of the Go components.
  let r = await run(bin("astro"), ["check"]);
  assert.equal(r.code, 0, r.out);
  // astro.config.mjs imports @gosfc/astro, whose types it finds.
  assert.match(r.out, /- 0 hints/);
  const types = readFileSync(path.join(example, ".astro", "integrations", "_gosfc_astro", "go-imports.d.ts"), "utf8");
  assert.match(types, /^declare module "go:(\*"|example\.com\/app\/src\/features\/cart\/_gosfc\/summary_vue" \{)/m);
  r = await run(process.execPath, [createRequire(path.join(example, "package.json")).resolve("vue-tsc/bin/vue-tsc.js"), "--noEmit"]);
  assert.equal(r.code, 0, r.out);
});

test("astro build: <script lang=go> runs in the browser", { skip: !existsSync(chromium) && "no Chromium" }, async (t) => {
  await buildExample();
  const server = createHttpServer((req, res) => {
    let file = path.join(outDir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (file.endsWith("/")) file += "index.html";
    if (!existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8");
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { chromium: pw } = await import("playwright-core");
  const browser = await pw.launch({ executablePath: chromium });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(`http://127.0.0.1:${server.address().port}/go/`, { waitUntil: "networkidle" });
  for (let i = 0; i < 3; i++) await page.click("#go-counter");
  await page.waitForFunction(() => document.querySelector("#go-counter")?.textContent === "3", null, { timeout: 5000 });
  assert.deepEqual(errors, []);
});

test("astro dev: Go frontmatter renders on the server and follows .go edits", async (t) => {
  const server = await dev({ root: example, logLevel: "silent", server: { port: 0 } });
  t.after(() => server.stop());
  const base = `http://localhost:${server.address.port}`;
  const get = async (p) => {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    return r.text();
  };
  let html = await get("/go/");
  assert.match(html, /合計: ¥440/);
  assert.match(html, /りんご: 360/);
  // The client script is served as a module.
  const script = /src="([^"]*go\.astro\?astro&(?:amp;)?type=script[^"]*)"/.exec(html)?.[1].replace(/&amp;/g, "&");
  assert.ok(script, "no client script in the page");
  const glue = await get(script);
  const id = /import "([^"]+)"/.exec(glue)?.[1];
  assert.ok(id, glue);
  assert.match(await get(id), /GosfcSetup\(\)/);

  edit(path.join(example, "src/features/cart/pkg/price.go"), "item.Price * item.Quantity", "item.Price * item.Quantity * 2");
  for (let i = 0; i < 50 && !/合計: ¥880/.test(html); i++) {
    await sleep(200);
    html = await get("/go/");
  }
  assert.match(html, /合計: ¥880/);
});

test("a Go type error fails astro build with the .vue position", async (t) => {
  // A second source tree in the same Go module and Astro project.
  const srcDir = path.join(example, "tmp-typeerror");
  rmSync(srcDir, { recursive: true, force: true });
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  mkdirSync(path.join(srcDir, "pages"), { recursive: true });
  mkdirSync(path.join(srcDir, "features", "cart"), { recursive: true });
  writeFileSync(path.join(srcDir, "pages", "index.astro"), '---\nimport Summary from "../features/cart/Summary.vue";\n---\n\n<Summary />\n');
  const summary = readFileSync(path.join(example, "src/features/cart/Summary.vue"), "utf8");
  writeFileSync(path.join(srcDir, "features/cart/Summary.vue"), summary.replace("cart.Total(items)", 'cart.Total("x")'));

  const err = await build({ root: example, srcDir, outDir: path.join(srcDir, "dist"), logLevel: "silent" }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, "build should fail");
  assert.match(err.message, /tmp-typeerror\/features\/cart\/Summary\.vue:17:21: cannot use "x" .*\[go\/types\]/);
  assert.doesNotMatch(err.message, /setup\.go|_gosfc|\.ts:\d/);
});

test("a Go type error in a Go frontmatter fails astro build with the .astro position", async (t) => {
  const srcDir = path.join(example, "tmp-astro-typeerror");
  rmSync(srcDir, { recursive: true, force: true });
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  mkdirSync(path.join(srcDir, "pages"), { recursive: true });
  writeFileSync(
    path.join(srcDir, "pages", "index.astro"),
    '---go\nimport cart "example.com/app/src/features/cart/pkg"\n\ntotal := cart.Total("x")\n---\n\n<p>{total}</p>\n',
  );

  const err = await build({ root: example, srcDir, outDir: path.join(srcDir, "dist"), logLevel: "silent" }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, "build should fail");
  assert.match(err.message, /tmp-astro-typeerror\/pages\/index\.astro:4:21: cannot use "x" .*\[go\/types\]/);
  assert.doesNotMatch(err.message, /setup\.go|_gosfc|\.ts:\d/);
});

test("@gosfc/astro adds @astrojs/vue only when the project has it", async () => {
  const { default: gosfc } = await import("../packages/astro/src/index.js");
  /** @param {string} dir @param {object} [options] */
  const added = async (dir, options) => {
    let integrations;
    await gosfc(options).hooks["astro:config:setup"]({
      config: { root: pathToFileURL(dir + path.sep), integrations: [] },
      updateConfig: (c) => (integrations = c.integrations),
    });
    return integrations.map((i) => i.name);
  };
  assert.deepEqual(await added(example), ["@astrojs/vue"]);
  assert.deepEqual(await added(example, { vue: false }), []);
  assert.deepEqual(await added(goOnly), []);
});

test("astro build: the browser's Go leaves out what only the server's Go needs", async (t) => {
  // A package the browser and the server share: Label is stored in an
  // interface value in both, and only the server calls its Describe through
  // an interface (an .astro frontmatter and an endpoint). The browser's
  // program does not call it, so its bundle has no Describe.
  const src = path.join(example, "src");
  const files = {
    "features/shared/label.go": 'package shared\n\ntype Label struct{ Name string }\n\nfunc (l Label) Describe() string { return "describe-" + l.Name + "-marker" }\n\nfunc Get(name string) any { return Label{name} }\n',
    "features/shared/server/server.go": 'package server\n\nimport "example.com/app/src/features/shared"\n\nfunc Describe(name string) string {\n\tif d, ok := shared.Get(name).(interface{ Describe() string }); ok {\n\t\treturn d.Describe()\n\t}\n\treturn ""\n}\n',
    "features/shared/Shared.vue": '<template><p class="shared">{{ label }}</p></template>\n\n<script setup lang="go">\nimport "example.com/app/src/features/shared"\n\nlabel := shared.Get("client") != nil\n</script>\n',
    "pages/shared.astro": '---go\nimport (\n\tserver "example.com/app/src/features/shared/server"\n\tShared "../features/shared/Shared.vue"\n)\n\ntext := server.Describe("page")\n---\n\n<p class="server">{text}</p>\n<Shared client:load />\n',
    "pages/describe.ts": 'import { Describe } from "go:example.com/app/src/features/shared/server";\n\nexport const GET = () => new Response(Describe("endpoint"));\n',
  };
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
    writeFileSync(path.join(src, f), c);
  }
  t.after(() => {
    rmSync(path.join(src, "features/shared"), { recursive: true, force: true });
    rmSync(path.join(src, "pages/shared.astro"), { force: true });
    rmSync(path.join(src, "pages/describe.ts"), { force: true });
  });
  const dist = path.join(example, "dist-shared");
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  await build({ root: example, outDir: dist, logLevel: "error" });
  assert.match(readFileSync(path.join(dist, "shared", "index.html"), "utf8"), /<p class="server">describe-page-marker<\/p>/);
  const assets = path.join(dist, "_astro");
  const client = readdirSync(assets).filter((f) => f.endsWith(".js")).map((f) => readFileSync(path.join(assets, f), "utf8")).join("\n");
  assert.match(client, /shared/);
  assert.doesNotMatch(client, /-marker/);
});

const goOnly = fileURLToPath(new URL("../examples/astro-go/", import.meta.url));

test("astro build: Go in .astro files without Vue installed", async () => {
  const require = createRequire(path.join(goOnly, "package.json"));
  assert.throws(() => require.resolve("@astrojs/vue"), { code: "MODULE_NOT_FOUND" });
  const dist = path.join(goOnly, "dist");
  rmSync(dist, { recursive: true, force: true });
  // With the command a project runs, which sets NODE_PATH to all packages of
  // the workspace when pnpm installed it.
  const r = spawnSync(path.join(goOnly, "node_modules/.bin/astro"), ["build"], { cwd: goOnly, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = readFileSync(path.join(dist, "index.html"), "utf8");
  assert.match(html, /<title>GO WITHOUT VUE<\/title>/);
  // The <script lang="go"> and the TypeScript script importing go:.
  const js = [...html.matchAll(/<script type="module" src="(\/_astro\/[^"]+\.js)"><\/script>/g)].map((m) => readFileSync(path.join(dist, m[1]), "utf8")).join("\n");
  assert.match(js, /go-counter/);
  assert.match(js, /getElementById\(`price`\)/);

  // Fully Go: a middleware (src/server) sets Astro.locals, which the Go
  // frontmatter reads with Astro.Locals().
  assert.match(html, /<p id="greeting">hello from Go middleware<\/p>/);
  // A dynamic page: GetStaticPaths, Astro.Param, Astro.URL, props from the
  // path, and a named export of a TypeScript module through //goesm:import.
  const post = readFileSync(path.join(dist, "posts/second-post/index.html"), "utf8");
  assert.match(post, /<h1>Second post<\/h1>/);
  assert.match(post, /<p id="post">\/posts\/second-post\/ \(2 words\)<\/p>/);
  assert.match(post, /<p id="greeting">hello from Go middleware<\/p>/);
  // An endpoint written in Go (routes option), with its GetStaticPaths.
  assert.deepEqual(JSON.parse(readFileSync(path.join(dist, "api/orange.json"), "utf8")), { id: "orange", path: "/api/orange.json" });
  // The server's Go stays out of the browser.
  assert.doesNotMatch(js, /hello from Go middleware|GetStaticPaths/);
});

test("astro dev: a Go frontmatter renders a component that a module exports by name", async (t) => {
  const require = createRequire(path.join(goOnly, "package.json"));
  const { dev } = await import(pathToFileURL(require.resolve("astro")).href);
  const page = path.join(goOnly, "src/pages/named.astro");
  writeFileSync(
    page,
    `---go
import "syscall/js"

//goesm:import "astro:transitions" ClientRouter
var ClientRouter js.Value
---
<html>
  <head><title>named</title><ClientRouter fallback="none" /></head>
  <body></body>
</html>
`,
  );
  t.after(() => rmSync(page, { force: true }));
  const server = await dev({ root: goOnly, logLevel: "silent", server: { port: 0 } });
  t.after(() => server.stop());
  const r = await fetch(`http://localhost:${server.address.port}/named`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<meta name="astro-view-transitions-fallback" content="none"/);
});

test("astro dev: a Go frontmatter reads the request, redirects, and declares prerender", async (t) => {
  const require = createRequire(path.join(goOnly, "package.json"));
  const { dev } = await import(pathToFileURL(require.resolve("astro")).href);
  const page = path.join(goOnly, "src/pages/gate.astro");
  writeFileSync(
    page,
    `---go
const Prerender = false

if Astro.URL().Query().Get("to") == "post" {
	Astro.Respond(Astro.Redirect("/posts/first-post/", 307))
}
query := Astro.URL().RawQuery

// The block's in the template, unlike in one of Vue.
func Symbol(s string) string { return "go " + s }
---
<p id="gate">{Symbol(query)}</p>
`,
  );
  t.after(() => rmSync(page, { force: true }));
  const server = await dev({ root: goOnly, logLevel: "silent", server: { port: 0 } });
  t.after(() => server.stop());
  const base = `http://localhost:${server.address.port}`;
  // Rendered on demand (Prerender is false): the page sees the query.
  let r = await fetch(base + "/gate?x=1");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<p id="gate"[^>]*>go x=1<\/p>/);
  r = await fetch(base + "/gate?to=post", { redirect: "manual" });
  assert.equal(r.status, 307);
  assert.equal(new URL(r.headers.get("location"), base).pathname, "/posts/first-post/");
  // The endpoint and the middleware in Go.
  r = await fetch(base + "/api/apple.json");
  assert.deepEqual(await r.json(), { id: "apple", path: "/api/apple.json" });
});

test("astro sync writes the types of go: imports", async () => {
  const require = createRequire(path.join(goOnly, "package.json"));
  const { sync } = await import(pathToFileURL(require.resolve("astro")).href);
  const types = path.join(goOnly, ".astro", "integrations", "_gosfc_astro", "go-imports.d.ts");
  rmSync(types, { force: true });
  await sync({ root: goOnly, logLevel: "error" });
  // goesm v0.0.1-beta.7 and older write no declaration files: every go:
  // import is then any.
  assert.match(readFileSync(types, "utf8"), /^declare module "go:(\*"|example\.com\/astrogo\/src\/lib" \{\n {2}export function Yen\(n: number\): string;)/m);
  assert.match(readFileSync(path.join(goOnly, ".astro", "types.d.ts"), "utf8"), /integrations\/_gosfc_astro\/go-imports\.d\.ts/);
});
