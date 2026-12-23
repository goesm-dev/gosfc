// Compares a screen written with <script setup lang="go"> (gosfc) and with
// <script setup lang="ts"> (plain Vue) in Chromium: the time of the first
// render and of updates, and the JavaScript heap the mounted screen holds.
// Prints a Markdown table.
//
//   node bench/ui.mjs [rounds] [tickets]
//
// The screen (src/go/board, src/ts/board) is a table of tickets with a
// component per cell, as in an issue tracker. Every round loads the
// production build of each side in a page of its own; times are the medians
// over the rounds.

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { chromium } from "playwright-core";
import { build } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const langs = ["go", "ts"];
const rounds = Number(process.argv[2] ?? 9);
const count = Number(process.argv[3] ?? 200);

export async function buildBoard(lang, outDir, options = {}) {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: lang === "go" ? [gosfc(), vue()] : [vue()],
    build: { outDir, emptyOutDir: true, rollupOptions: { input: path.join(root, "src", lang, "board", "main.js"), output: { entryFileNames: "board.js" } }, ...options },
  });
}

/** Serves dir and an empty page that loads board.js. */
export function serve(dir) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    // Isolated pages have a clock of 5 µs instead of 100 µs.
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (url.pathname.endsWith(".js")) {
      res.setHeader("Content-Type", "text/javascript");
      res.end(readFileSync(path.join(dir, url.pathname)));
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="${url.searchParams.get("side")}/board.js"></script>`);
    }
  });
  return new Promise((resolve) => server.listen(0, () => resolve({ server, url: `http://localhost:${server.address().port}/` })));
}

export function launch() {
  const executablePath = [process.env.CHROMIUM_PATH, chromium.executablePath(), "/opt/pw-browsers/chromium", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
  return chromium.launch({ executablePath });
}

// Runs in the page: mounts the board and times it, then the updates.
async function run(count) {
  // Vue updates the page in a microtask, so it is up to date some microtasks
  // later. A task would come after a frame now and then, whose style and
  // layout are the same on both sides.
  const settle = async () => {
    for (let i = 0; i < 20; i++) await null;
  };
  const time = async (f) => {
    const t = performance.now();
    f();
    await settle();
    return performance.now() - t;
  };
  const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
  const several = async (n, f) => {
    const xs = [];
    for (let i = 0; i < n; i++) xs.push(await time(() => f(i)));
    return median(xs);
  };
  const el = document.querySelector("#app");
  const $ = (s) => el.querySelector(s);
  const out = {};
  out.first = await time(() => window.mountBoard(el, count));
  const click = (s) => $(s).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const type = (s) => {
    $("input[type=search]").value = s;
    $("input[type=search]").dispatchEvent(new Event("input", { bubbles: true }));
  };
  const html = [el.innerHTML];
  out.counter = await several(15, () => click("#tick"));
  out.select = await several(15, (i) => {
    const box = el.querySelectorAll("input[type=checkbox]")[i * 3];
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
  });
  out.open = await several(15, (i) => el.querySelectorAll("td a")[i * 3].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  out.status = await several(15, (i) => el.querySelectorAll(".badge")[i * 3].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  out.add = await several(5, () => click("#add"));
  out.sort = await several(5, () => click("#sort"));
  html.push(el.innerHTML);
  out.filter = await several(5, (i) => type(["export", "", "report", "", "update"][i]));
  html.push(el.innerHTML);
  type("");
  await settle();
  html.push(el.innerHTML);
  return { out, html };
}

const heapOf = async (cdp) => {
  for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
  return (await cdp.send("Runtime.getHeapUsage")).usedSize;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = path.join(root, "dist", "ui");
  for (const lang of langs) await buildBoard(lang, path.join(dist, lang));
  const { server, url } = await serve(dist);
  const browser = await launch();
  const samples = { go: [], ts: [] };
  const html = {};
  for (let i = 0; i < rounds; i++) {
    for (const lang of i % 2 ? [...langs].reverse() : langs) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e));
      const cdp = await page.context().newCDPSession(page);
      await page.goto(`${url}?side=${lang}`);
      await page.waitForFunction(() => window.mountBoard);
      // The heap of the mounted screen, in the page before the updates.
      const loaded = await heapOf(cdp);
      const mounted = await page.evaluate((n) => {
        const el = document.createElement("div");
        document.body.append(el);
        window.probe = [el, window.mountBoard(el, n)];
      }, count).then(() => heapOf(cdp));
      await page.evaluate(() => {
        window.probe[1].unmount();
        window.probe[0].remove();
        window.probe = null;
      });
      // A page of its own for the times, so that the first render is one.
      await page.reload();
      await page.waitForFunction(() => window.mountBoard);
      const r = await page.evaluate(run, count);
      if (errors.length) throw errors[0];
      samples[lang].push({ ...r.out, loaded, heap: mounted - loaded });
      html[lang] = r.html;
      await page.close();
    }
  }
  await browser.close();
  server.close();
  rmSync(path.join(root, "dist"), { recursive: true, force: true });
  html.go.forEach((h, i) => {
    if (h !== html.ts[i]) throw new Error(`Go and TypeScript boards render differently (state ${i}):\n${h.slice(0, 2000)}\n${html.ts[i].slice(0, 2000)}`);
  });
  const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
  const of = (lang, k) => median(samples[lang].map((s) => s[k]));
  const ms = (v) => `${v.toFixed(2)} ms`;
  const mb = (v) => `${(v / 2 ** 20).toFixed(2)} MiB`;
  console.log(`${count} tickets, median of ${rounds} page loads per side\n`);
  console.log('| | gosfc (`lang="go"`) | Vue (`lang="ts"`) | ratio |');
  console.log("|---|---:|---:|---:|");
  for (const [k, label, format] of [
    ["first", "First render", ms],
    ["counter", "Update a counter next to the table", ms],
    ["select", "Select a row", ms],
    ["open", "Highlight a row", ms],
    ["status", "Change the status of a row", ms],
    ["add", "Add a row", ms],
    ["sort", "Reverse the rows", ms],
    ["filter", "Filter the rows", ms],
    ["heap", "Heap of the mounted screen", mb],
    ["loaded", "Heap before it is mounted", mb],
  ]) {
    const [go, ts] = [of("go", k), of("ts", k)];
    console.log(`| ${label} | ${format(go)} | ${format(ts)} | ${(go / ts).toFixed(2)}x |`);
  }
}
