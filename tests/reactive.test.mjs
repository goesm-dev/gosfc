// Reactivity of <script setup lang="go"> through the vue package
// (github.com/goesm-dev/gosfc/vue) in a browser: Refs set by goroutines,
// Computeds, watchers, lifecycle hooks, v-model, template refs, props that
// change, prop defaults and emits, and state shared by components.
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

test("vue package: Refs, Computeds, watchers, hooks, v-model, template refs, function refs, props and emits", { skip: !existsSync(chromium) && "no Chromium" }, async (t) => {
  const { chromium: pw } = await import("playwright-core");
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: [gosfc(), vue()], server: { port: 0 } });
  await server.listen();
  t.after(() => server.close());
  const browser = await pw.launch({ executablePath: chromium });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "warning" && errors.push(m.text()));
  await page.goto(new URL("reactive.html", server.resolvedUrls.local[0]).href, { waitUntil: "networkidle" });
  await page.waitForSelector(".ticks");
  const text = (sel) => page.textContent(sel);
  const waitText = (sel, v) => page.waitForFunction(([sel, v]) => document.querySelector(sel)?.textContent === v, [sel, v], { timeout: 20000 });

  // A goroutine started in OnMounted sets a Ref of another package three
  // times; the bound Ref, a Computed, a Go function called from the
  // template, a watcher and a child's props all follow.
  await waitText(".ticks", "3");
  assert.equal(await text(".doubled"), "6");
  assert.equal(await text(".parity"), "odd");
  assert.equal(await text(".watched"), "3");
  // A watcher runs only when its value changes, not on every change of
  // the Refs it reads.
  assert.equal(await text(".steady"), "0");
  await waitText(".slow", "3");
  await waitText(".slowest", "3");
  assert.equal(await text(".mounted"), "true");
  assert.equal(await text(".canvas"), "CANVAS");

  // Both components import package clock: one Ref, one value.
  assert.equal(await text(".child .shared"), "3");
  assert.equal(await page.locator(".child .shared").nth(1).textContent(), "3");

  // Attributes that are not Props fields fall through to the root element.
  assert.equal(await page.locator(".child.first").count(), 1);

  // Props follow the parent; the child's watcher on a prop runs.
  assert.equal(await text(".child .label"), "gopher");
  assert.equal(await text(".child .seen"), "3");

  // v-model writes the Ref; the template and the child's prop follow.
  await page.fill("input.name", "vue");
  await waitText(".greeting", "Hello, VUE");
  assert.equal(await text(".child .label"), "vue");
  // Another prop changing does not wake the watcher on count.
  assert.equal(await text(".child .seen"), "3");

  // Prop defaults: a field's default tag fills a prop the parent leaves out.
  assert.equal(await text(".child .size"), "20");
  assert.equal(await page.locator(".child .label").nth(1).textContent(), "defaults");
  // The Vue props are typed: a bool field is a Boolean prop, so a bare
  // attribute is true and a missing one false, and Vue applies the default
  // tag (the template reads the Vue props open and size directly).
  assert.equal(await page.locator(".child .vue-props").nth(0).textContent(), "false false 20");
  assert.equal(await page.locator(".child .vue-props").nth(1).textContent(), "true true 20");
  // A prop whose json key is hyphenated.
  assert.equal(await page.locator(".child .note").nth(1).textContent(), "noted");

  // Emits: the child's event reaches the parent's Go handler with its arguments.
  await page.click(".child button");
  await waitText(".picked", "vue:!!!");

  // A Go function held by a Ref updates the bindings it changes.
  await page.click("button.bump");
  await waitText("button.bump", "1");

  // A function ref calls Go while Vue patches the page: the call does not
  // render the component again, which would call the ref again, forever.
  assert.equal(await text(".fref-calls"), "0");
  assert.equal(await text(".fref-tags"), "[]");
  await page.click("button.fref-bump");
  await waitText("button.fref-bump", "1");
  assert.equal(await text(".fref-calls"), "1");
  assert.equal(await text(".fref-tags"), '[\n  "P"\n]');
  await page.click("button.fref-bump");
  await waitText("button.fref-bump", "2");
  assert.equal(await text(".fref-calls"), "2");

  // The same for a function the component gives the content of its slot,
  // where the first call after the mount is one of a patch (a new tick is a
  // new prop): the component renders once more, which shows that call, and
  // then once for each of the two other ticks.
  assert.equal(await text(".sref-calls"), "4");

  // An event the child emits is the component's own: @click does not also
  // reach the root element, whose click it would be called for again. A
  // listener of another event does.
  await page.click("button.press");
  await waitText("button.press", "1 1");
  assert.equal(await text("button.press"), "1 1");

  // vue.Expose: the parent calls what the child exposes through its template
  // ref; a Ref reads as its value. Watchers run as their flush option says,
  // and a js.Value is a watch source.
  assert.equal(await text(".exp-el"), "SPAN");
  await page.click("button.use-exposed");
  await waitText("button.use-exposed", "exposer:++");
  await waitText(".exp-count", "2");
  await waitText(".exp-post", "2");
  assert.equal(await text(".exp-pre"), "1");
  assert.equal(await text(".exp-sync"), "2");

  assert.deepEqual(errors, []);
});

test("a template ref to a component that is not closed is its public instance, untouched", { skip: !existsSync(chromium) && "no Chromium" }, async (t) => {
  const { chromium: pw } = await import("playwright-core");
  const options = () => ({ root, configFile: false, logLevel: "silent", plugins: [gosfc(), vue()] });
  const browser = await pw.launch({ executablePath: chromium });
  t.after(() => browser.close());
  const outDir = mkdtempSync(path.join(tmpdir(), "gosfc-openref-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dev = async () => {
    const server = await createServer({ ...options(), server: { port: 0 } });
    await server.listen();
    return server;
  };
  const built = async () => {
    await build({ ...options(), build: { outDir, rollupOptions: { input: path.join(root, "openref.html") } } });
    return preview({ ...options(), build: { outDir }, preview: { port: 0 } });
  };
  for (const [name, serve] of [["dev", dev], ["build", built]]) {
    const server = await serve();
    t.after(() => server.close());
    const p = await browser.newPage();
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    // In development Vue warns when the keys of the instance are enumerated.
    p.on("console", (m) => m.type() === "warning" && errors.push(m.text()));
    await p.goto(new URL("openref.html", server.resolvedUrls.local[0]).href, { waitUntil: "networkidle" });
    for (const n of ["3", "5"]) {
      await p.click("button.open-add");
      await p.waitForFunction((n) => document.querySelector(".open-add").textContent === n && document.querySelector(".open-n").textContent === n, n, { timeout: 20000 });
    }
    // In a build the instance leads to Vue's internals, and through them to
    // everything the app provides: nothing walked them.
    assert.equal(await p.evaluate(() => window.probeReads), 0, name);
    assert.deepEqual(errors, [], name);
  }
});
