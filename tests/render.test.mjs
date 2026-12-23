// What a component with a Go block renders again: only what changed. Vue
// compares the values it shows and passes on by identity, so a value read from
// Go again must be the same value where it is equal (runtime/handles.js), and
// the Go side must get exactly the props that changed (runtime/bridge.js).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { build, createServer, preview } from "vite";

const root = fileURLToPath(new URL("./fixtures/app/", import.meta.url));
const chromium = process.env.CHROMIUM ?? "/opt/pw-browsers/chromium";

test("only the components whose values changed render again", { skip: !existsSync(chromium) && "no Chromium" }, async (t) => {
  const { chromium: pw } = await import("playwright-core");
  const options = () => ({ root, configFile: false, logLevel: "silent", plugins: [gosfc(), vue()] });
  const browser = await pw.launch({ executablePath: chromium });
  t.after(() => browser.close());
  const outDir = mkdtempSync(path.join(tmpdir(), "gosfc-render-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dev = async () => {
    const server = await createServer({ ...options(), server: { port: 0 } });
    await server.listen();
    return server;
  };
  const built = async () => {
    await build({ ...options(), build: { outDir, rollupOptions: { input: path.join(root, "render.html") } } });
    return preview({ ...options(), build: { outDir }, preview: { port: 0 } });
  };
  // A build compiles the template into the setup function, development does
  // not: the template reaches the bindings in two ways.
  for (const [name, serve] of [["dev", dev], ["build", built]]) {
    await t.test(name, async (t) => {
      const server = await serve();
      t.after(() => server.close());
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => m.type() === "warning" && errors.push(m.text()));
      await page.goto(new URL("render.html", server.resolvedUrls.local[0]).href, { waitUntil: "networkidle" });
      await page.waitForSelector(".speak", { timeout: 10000 }).catch(() => assert.fail(`the page shows nothing: ${errors.join("\n")}`));
      const text = (sel) => page.textContent(sel);
      const rows = () => page.locator("p.ref").allTextContents();
      // The rows Vue rendered again since the last call.
      const updates = () => page.evaluate(() => (window.updates ?? []).splice(0));
      const click = async (sel) => {
        await page.click(sel);
        await page.evaluate(() => new Promise((r) => setTimeout(r)));
      };
      assert.deepEqual(await rows(), ["a あ 1 1", "b い 0 0", "c う 2 2"]);
      assert.deepEqual(await updates(), []);

      // A Go call that changes another variable.
      await click(".bump");
      assert.equal(await text(".bump"), "1");
      assert.deepEqual(await updates(), []);

      // One item changes, in a new slice and in place.
      await click(".rename");
      assert.deepEqual(await rows(), ["a あ 1 1", "b い+ 0 0", "c う 2 2"]);
      assert.deepEqual(await updates(), ["ref:b"]);
      await click(".touch");
      assert.equal((await rows())[0], "a あ! 1 1");
      assert.deepEqual(await updates(), ["ref:a"]);

      // The items move: the rows move with them.
      await click(".reverse");
      assert.deepEqual(await rows(), ["c う 2 2", "b い+ 0 0", "a あ! 1 1"]);
      assert.deepEqual(await updates(), []);

      // A function that the block gives another value.
      assert.equal(await text(".speak"), "hey");
      assert.equal(await text(".shape"), '{"N":1,"M":2} [{"N":1},["hey"]] 3');
      await click(".louder");
      assert.equal(await text(".speak"), "HEY");
      assert.equal(await text(".shape"), '{"N":1} [{"N":1},["HEY"]] 3');
      assert.deepEqual(await updates(), []);

      // Props by their Go names and of an embedded struct; one left out has
      // its default or zero value again, and a watcher sees a change before
      // the component renders.
      assert.equal(await text(".detail"), "one 3 true - ");
      await click(".next");
      assert.equal(await text(".detail"), "two 3 false n <two>");
      await click(".next");
      assert.equal(await text(".detail"), " 5 false - <two><>");

      // vue.Expose called by a package.
      await click(".exposed");
      assert.equal(await text(".exposed"), "42");
      assert.deepEqual(errors, []);
    });
  }
});
