// The Go packages that the pages of an app share, in a production build:
// each page loads what it uses of them (goesm emit-ts -parts), and the
// components outside Vite's root share their state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { build, preview } from "vite";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { scanGoModule } from "../packages/vite/src/compile.js";
import { findGoModule } from "../packages/vite/src/gomod.js";
import { GoProgram } from "../packages/vite/src/program.js";

const root = fileURLToPath(new URL("./fixtures/app/src/divide/site/", import.meta.url));
const chromium = process.env.CHROMIUM ?? "/opt/pw-browsers/chromium";
const divides = /^\s+-parts\b/m.test(spawnSync("go", ["tool", "goesm", "emit-ts", "-h"], { cwd: root, encoding: "utf8" }).stderr);
const skip = !divides && "the pinned goesm does not divide modules (emit-ts -parts)";

test("a build divides Go packages between the pages that use them", async (t) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "gosfc-divide-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const config = { root, configFile: false, logLevel: "silent", plugins: [gosfc({ dts: false }), vue()], build: { outDir, emptyOutDir: true, minify: false, rolldownOptions: { input: { one: path.join(root, "one.html"), two: path.join(root, "two.html") } } } };
  const { output } = await build(config);
  const chunks = new Map(output.filter((o) => o.type === "chunk").map((c) => [c.fileName, c]));
  /** The code the page name loads. */
  const loaded = (name) => {
    const files = new Set([[...chunks.values()].find((c) => c.isEntry && c.name === name).fileName]);
    for (const f of files) for (const i of chunks.get(f).imports) files.add(i);
    return [...files].map((f) => chunks.get(f).code).join("\n");
  };
  assert.match(loaded("one"), /is what page one says/);
  assert.match(loaded("two"), /is what page two says/);
  await t.test("no page loads what only the other one uses", { skip }, () => {
    assert.doesNotMatch(loaded("one"), /is what page two says/);
    assert.doesNotMatch(loaded("two"), /is what page one says/);
  });

  await t.test("the pages run (browser)", { skip: !existsSync(chromium) && "no Chromium" }, async (t) => {
    const { chromium: pw } = await import("playwright-core");
    const server = await preview({ ...config, plugins: [], preview: { port: 0 } });
    t.after(() => server.close());
    const browser = await pw.launch({ executablePath: chromium });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const text = async (file, sel) => {
      await page.goto(new URL(file, server.resolvedUrls.local[0]).href);
      return page.textContent(sel);
    };
    assert.equal(await text("one.html", ".text"), "1 one one is what page one says");
    assert.equal(await text("one.html", ".badge"), "2 BADGE");
    assert.equal(await text("two.html", ".text"), "1 two is what page two says");
    assert.equal(await text("two.html", ".level"), "level 2");
    assert.deepEqual(errors, []);
  });
});

test("the scan of a build follows the imports out of the root", async () => {
  const resolve = async (spec, importer) => {
    if (spec === "vue") throw new Error("not found");
    return path.resolve(path.dirname(importer), spec) + "?v=1";
  };
  const scan = async (opts) => (await scanGoModule(root, findGoModule(root), [], opts)).blocks.map((b) => path.basename(b.filename)).sort();
  assert.deepEqual(await scan({ env: "client" }), ["One.vue", "Two.vue"]);
  assert.deepEqual(await scan({ resolve }), ["Badge.vue", "Level.vue", "One.vue", "Two.vue"]);
  assert.deepEqual(await scan({ env: "client", resolve, serverOnly: (f) => path.basename(f) === "two.js" }), ["Badge.vue", "One.vue", "Two.vue"]);
});

test("Go that a build finds after it read modules that would be others with it is an error", async (t) => {
  // Only the glob of a component that Go imports names ../ui/Late.vue, and
  // only this one prints a words.Late: without it, no code calls its String.
  const site = path.join(root, "../late/site");
  t.after(() => rmSync(path.dirname(site), { recursive: true, force: true }));
  const late = path.join(site, "../ui/Late.vue");
  const block = (template, imports, text) => `<template>${template}</template>

<script setup lang="go">
import (
	"example.com/fixture/src/divide/words"
	${imports}
)

var Text = ${text}
</script>
`;
  const files = {
    "main.js": 'export { default } from "./App.vue";\n',
    "App.vue": block("<p>{{ Text }} <Late /></p>", '"syscall/js"', "words.ForOne()").replace("\nvar Text", '\n//goesm:import "./Any.vue"\nvar Late js.Value\n\nvar Text'),
    "Any.vue": '<template><component :is="late" /></template>\n\n<script setup>\nconst [late] = Object.values(import.meta.glob("../ui/*.vue", { eager: true, import: "default" }));\n</script>\n',
    [late]: block("<b>{{ Text }}</b>", '"fmt"', "fmt.Sprint(words.Late(2))"),
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.resolve(site, f)), { recursive: true });
    writeFileSync(path.resolve(site, f), text);
  }
  const outDir = path.join(site, "dist");
  const run = (options) => build({ root: site, configFile: false, logLevel: "silent", plugins: [gosfc({ dts: false, ...options }), vue()], build: { outDir, ssr: true, rolldownOptions: { input: path.join(site, "main.js") } } });
  await assert.rejects(run(), /ui\/Late\.vue:3:1: gosfc finds this Go too late: .* already compiled, and .*example\.com\/fixture\/src\/divide\/words.* would be compiled differently/);

  await run({ entries: () => [late] });
  const { default: App } = await import(pathToFileURL(path.join(outDir, "main.js")).href);
  assert.match(await renderToString(createSSRApp(App)), /is what page one says <b>late 2<\/b>/);
});

test("the server's program starts without the Go of <script> elements, and with the entries in hidden directories", async (t) => {
  const dir = path.join(root, "../scan");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (f, text) => {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
    return path.join(dir, f);
  };
  write("Go.astro", '---go\nn := 1\n---\n<p>{n}</p>\n<script lang="go">\nprintln(1)\n</script>\n');
  write("Ts.astro", '---\nimport { A } from "go:example.com/a";\n---\n<p>{A()}</p>\n<script>\nimport { B } from "go:example.com/b";\nB();\n</script>\n');
  const entries = [write(".gen/route.js", 'export * from "go:example.com/route";\n')];
  const scan = async (opts) => {
    const { blocks, imports } = await scanGoModule(dir, findGoModule(dir), [], opts);
    return [...blocks.map((b) => path.posix.basename(b.importPath)), ...imports.map(([p]) => path.posix.basename(p))].sort();
  };
  assert.deepEqual(await scan({ env: "server", entries }), ["a", "go_astro", "route"]);
  assert.deepEqual(await scan({ env: "client", entries, serverOnly: (f) => entries.includes(f) }), ["b", "go_astro_script0"]);
  assert.deepEqual(await scan(), ["a", "b", "go_astro", "go_astro_script0"]);
});

test("what joins a divided program later leaves its modules as they are", { skip }, async () => {
  const mod = findGoModule(root);
  const words = "example.com/fixture/src/divide/words";
  const program = new GoProgram(mod, () => scanGoModule(root, mod, [], { env: "client" }), { divide: true });
  await program.ready;
  const one = [...program.blocks.values()].find((b) => path.basename(b.filename) === "One.vue");
  await program.lowerBlock(one);
  const parts = program.serve();
  const ofWords = parts.map((m) => m.importPath).filter((p) => p.split("$")[0] === words);
  assert.ok(ofWords.length > 1, ofWords.join());
  assert.deepEqual(program.serve(), []);

  // Another plugin changed the block since the scan read it: its module is
  // whole, and finds in each package what the first compilation has of it.
  await program.lowerBlock({ ...one, go: one.go.replace("words.ForOne()", "words.ForTwo()") });
  const [block, ...all] = program.serve();
  assert.equal(block.importPath, one.importPath);
  assert.match(block.code, /^import \* as \w+ from "[./]+\/words\$all\.ts";$/m);
  assert.ok(all.every((m) => m.pure && m.importPath.endsWith("$all")));
  const exported = all.find((m) => m.importPath === words + "$all").code;
  assert.equal(exported, ofWords.map((p) => `export * from "./${path.posix.basename(p)}.ts";\n`).join(""));

  // What it calls is not in the modules of the first compilation: only fmt
  // calls the method, and nothing printed the type.
  const late = { ...one, go: one.go.replace("words.ForOne()", "fmt.Sprint(words.Late(1))").replace('"strconv"', '"fmt"\n\t"strconv"') };
  await assert.rejects(program.lowerBlock(late), /gosfc finds this Go too late: .* already compiled, and .*\/divide\/words/);

  // JavaScript imports a package that only Go did.
  await assert.rejects(program.lowerImport(words, "/late.js"), /^Error: gosfc: \/late\.js imports go:example\.com\/fixture\/src\/divide\/words, /);
});
