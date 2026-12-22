// The Go packages that the pages of an app share, in a production build:
// each page loads what it uses of them (goesm emit-ts -parts), and a
// component outside Vite's root, which gosfc finds while the app is built,
// shares their state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { build, preview } from "vite";

const root = fileURLToPath(new URL("./fixtures/app/src/divide/site/", import.meta.url));
const chromium = process.env.CHROMIUM ?? "/opt/pw-browsers/chromium";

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
  await t.test("no page loads what only the other one uses", (t) => {
    const help = spawnSync("go", ["tool", "goesm", "emit-ts", "-h"], { cwd: root, encoding: "utf8" }).stderr;
    if (!/^\s+-parts\b/m.test(help)) return t.skip("the pinned goesm does not divide modules (emit-ts -parts)");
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
    assert.deepEqual(errors, []);
  });
});
