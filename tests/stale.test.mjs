// What a dev server serves after the files a program is compiled from
// change, come or go, through its own file watcher. Runs in its own process
// because @vitejs/plugin-vue keeps module-level descriptor caches.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import gosfc from "@gosfc/vite";
import { createServer } from "vite";

// An app of its own: the fixture app takes longer to compile.
const app = fileURLToPath(new URL("./fixtures/app/", import.meta.url));
const root = fileURLToPath(new URL("./fixtures/stale/", import.meta.url));
const dir = path.join(root, "src");
const write = (file, text) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const remove = (file) => rmSync(path.join(dir, file));

/** A JavaScript module whose value is what the Go function N of package pkg returns. */
const user = (pkg) => `import { N } from "go:example.com/fixture/src/${pkg}";\n\nexport const value = N();\n`;
const component = (pkg, expr) => `<template><p>{{ n }}</p></template>

<script setup lang="go">
import "example.com/fixture/src/${pkg}"

n := ${expr}
</script>
`;

/** @type {import("vite").ViteDevServer} */
let server;
/** The messages the server sent the browser. @type {any[]} */
const sent = [];
before(async () => {
  mkdirSync(root, { recursive: true });
  for (const f of ["go.mod", "go.sum"]) copyFileSync(path.join(app, f), path.join(root, f));
  write("whole/n.go", "package whole\n\nvar n = 1\n\nfunc N() int { return n }\n");
  write("whole.js", user("whole"));
  write("lacks/lacks.go", "package lacks\n");
  write("Lacks.vue", component("lacks", "lacks.N()"));
  write("rate/rate.go", "package rate\n\nconst Rate = 2\n");
  write("rated/n.go", 'package rated\n\nimport "example.com/fixture/src/rate"\n\nfunc N() int { return rate.Rate }\n');
  write("rated.js", user("rated"));
  write("text/n.go", 'package text\n\nimport _ "embed"\n\n//go:embed n.txt\nvar text string\n\nfunc N() string { return text }\n');
  write("text/n.txt", "one");
  write("text.js", user("text"));
  server = await createServer({ root, configFile: false, logLevel: "silent", plugins: [gosfc({ dts: false }), vue()], server: { port: 0 } });
  const send = server.ws.send;
  server.ws.send = (...args) => (sent.push(args[0]), send.apply(server.ws, args));
  await server.listen();
});
after(async () => {
  await server?.close();
  rmSync(root, { recursive: true, force: true });
});

/** Waits until get returns what matches want. */
async function until(get, want) {
  let got;
  for (const end = Date.now() + 20000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
    got = await get().catch((e) => e.message);
    if (want instanceof RegExp ? want.test(got) : got === want) return;
  }
  assert.fail(`still ${got}, not ${want}`);
}
const value = (file) => async () => (await server.ssrLoadModule("/src/" + file)).value;
const code = (file) => async () => (await server.transformRequest("/src/" + file)).code;

test("a .go file added to a package and removed again", async () => {
  await until(value("whole.js"), 1);
  await code("whole.js")(); // in the browser too
  sent.length = 0;
  write("whole/init.go", "package whole\n\nfunc init() { n = 2 }\n");
  await until(value("whole.js"), 2);
  await until(async () => sent.some((m) => m.type === "full-reload"), true);
  remove("whole/init.go");
  await until(value("whole.js"), 1);
});

test("a function a component lacks, added to a file and in a file of its own", async () => {
  await until(code("Lacks.vue"), /undefined: lacks\.N/);
  write("lacks/lacks.go", "package lacks\n\nfunc N() int { return 1 }\n");
  await until(code("Lacks.vue"), /gosfc/);
  write("lacks/lacks.go", "package lacks\n");
  await until(code("Lacks.vue"), /undefined: lacks\.N/);
  write("lacks/n.go", "package lacks\n\nfunc N() int { return 1 }\n");
  await until(code("Lacks.vue"), /gosfc/);
  remove("lacks/n.go");
  await until(code("Lacks.vue"), /undefined: lacks\.N/);
});

test("a constant in a package without code", async () => {
  await until(value("rated.js"), 2);
  write("rate/rate.go", "package rate\n\nconst Rate = 3\n");
  await until(value("rated.js"), 3);
});

test("a file a package embeds", async () => {
  await until(value("text.js"), "one");
  write("text/n.txt", "two");
  await until(value("text.js"), "two");
});

test("files that match what a package embeds, added and removed", async () => {
  write("tree/n.go", `package tree

import "embed"

//go:embed files/*/*.txt files/all
var tree embed.FS

func N() int {
	n := 0
	for _, dir := range []string{"files/all", "files/some"} {
		entries, _ := tree.ReadDir(dir)
		n += len(entries)
	}
	return n
}
`);
  write("tree.js", user("tree"));
  await until(value("tree.js"), /pattern files\/\*\/\*\.txt: no matching files found/);
  write("tree/files/some/a.txt", "a");
  await until(value("tree.js"), /pattern files\/all: no matching files found/);
  write("tree/files/all/b.json", "{}");
  await until(value("tree.js"), 2);
  // Other than the files embedded so far by its extension.
  write("tree/files/all/c.css", "");
  await until(value("tree.js"), 3);
  write("tree/files/some/d.css", "");
  remove("tree/files/all/b.json");
  await until(value("tree.js"), 2);
});
