// @gosfc/vite: compiles <script setup lang="go"> in Vue SFCs, and the Go
// frontmatter (---go) and <script lang="go"> of .astro files, through goesm.
//
// The plugin runs before @vitejs/plugin-vue (enforce: "pre") and only touches
// .vue files that contain <script setup lang="go">. Everything else, including
// Vue + TypeScript components, reaches @vitejs/plugin-vue unchanged. It does
// not compile templates or styles, bundle, or render: plugin-vue, Vite,
// Rolldown and Vue do.
//
// .astro files with Go are rewritten when they are loaded rather than in
// transform, because Astro's own plugin compiles them in its transform, which
// may run first. Astro reads the source of an .astro file through the plugin
// container's load as well (for its sub-requests), so it always sees the
// rewritten file: TypeScript frontmatter and plain <script> elements.
//
// It also serves the TypeScript tree goesm produced, as virtual modules whose
// ids follow goesm's output layout below gosfc:goesm/:
//   go:<import path>      -> gosfc:goesm/<import path>.<hash>.ts (the glue's import, or an
//                            import from a .js / .ts / .astro module, which compiles
//                            that package in the importing file's Go module)
//   "./x.ts", "../y.ts"   -> resolved relative to the importing virtual id
//                            (the runtime's files import each other this way)
//   gosfc:bridge.js       -> runtime/bridge.js (template bindings)
//   gosfc:astro.js        -> runtime/astro.js (Go frontmatter bindings)
//   gosfc:convert.js      -> runtime/convert.js (binding values and props, used by both)
//   gosfc:handles.js      -> runtime/handles.js (Go objects shown to templates, used by both)
//   gosfc:astro-script/<n>/<file>.js
//                         -> the n-th <script lang="go"> of an .astro file, compiled
//                            when requested (also in Astro's client build, which has
//                            its own plugin instance)
// The ids end in .ts so that Vite's own TypeScript transform handles them,
// and each load returns goesm's source map (generated TS -> .vue / .go),
// which Vite composes into the final JS -> .vue / .go map.
//
// The Go blocks of an app and the packages its JavaScript imports with go: are
// one goesm program per Go module and environment (program.js), so a package
// has one module and one state for every component of the browser, and one
// for the server. The browser's program leaves out the Go that only the
// server runs (the frontmatter of .astro files, the go: imports of files
// options.serverOnly names), so that what the server's Go needs (the parts of
// the standard library and of its packages that this Go reaches) does not
// change the code the browser gets. A package's module id is its import
// path (gosfc:goesm/<import path>.ts), with the number of its program for the
// programs after the first (the other environment, other Go modules). When a
// compilation changes a module, its module is invalidated: Vite's HMR takes
// a .go edit to the components using the package, and a page whose modules
// a component edit changed besides the component's own package reloads.
//
// In a build for the browser a package has several modules (gosfc:goesm/<import
// path>.ts, <import path>$1.ts ...), each with what the same components use of
// it: a bundler puts a module in one chunk, and a page would load what only
// other pages use.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASTRO_RUNTIME_ID,
  compileAstro,
  compileAstroScript,
  compileSfc,
  goImports,
  mayHaveGoAstro,
  mayHaveGoSetup,
  parseAstroScriptId,
  placeholderSfc,
  RUNTIME_ID,
  scanAstro,
  scanGoModule,
  vueGoImports,
} from "./compile.js";
import { findGoModule, goStamp } from "./gomod.js";
import { GoProgram } from "./program.js";
import { goImportTypes, writeTypes } from "./types.js";

const PREFIX = "gosfc:";
const TREE_PREFIX = PREFIX + "goesm/";
const GO_PREFIX = TREE_PREFIX;
const RT_PREFIX = TREE_PREFIX + "@goesm/runtime/";
const BRIDGE_ID = RUNTIME_ID;
// Relative specifiers in goesm's modules: import / export ... from "./x.ts", import("../y.ts").
const REL_IMPORTS = /(\b(?:from|import)\s*\(?\s*)"(\.\.?\/[^"]+)"/g;
const CONVERT_ID = PREFIX + "convert.js";
const HANDLES_ID = PREFIX + "handles.js";
/** virtual id -> runtime file of gosfc */
const RUNTIME_FILES = new Map(
  [
    [BRIDGE_ID, "bridge.js"],
    [ASTRO_RUNTIME_ID, "astro.js"],
    [CONVERT_ID, "convert.js"],
    [HANDLES_ID, "handles.js"],
  ].map(([id, f]) => [id, fileURLToPath(new URL("../runtime/" + f, import.meta.url))]),
);

/**
 * The .vue file whose main module id requests, or undefined. As for
 * @vitejs/plugin-vue, an id with ?vue (a request for one of its blocks),
 * ?raw or ?url is not the main module, and one with other query parameters
 * (Astro's ?astro-retry=..., a cache buster) is: plugin-vue compiles it,
 * and serves its blocks from that compilation, so its Go block must have
 * been replaced first.
 * @param {string} id
 * @returns {string | undefined}
 */
function vueMainFile(id) {
  if (id.includes("\0")) return undefined;
  const q = id.indexOf("?");
  const file = q < 0 ? id : id.slice(0, q);
  if (!file.endsWith(".vue")) return undefined;
  if (q >= 0) {
    const query = new URLSearchParams(id.slice(q + 1));
    if (query.has("vue") || query.has("raw") || query.has("url")) return undefined;
  }
  return file;
}

/**
 * The environment a hook runs in: "client" for the browser's, "server" for
 * any other (SSR, or no environments).
 * @param {any} ctx a hook's this
 * @returns {"client" | "server"}
 */
const envOf = (ctx) => (ctx?.environment?.config?.consumer === "client" ? "client" : "server");

/**
 * @param {{ dts?: string | false | (() => string | undefined), serverOnly?: (file: string) => boolean, entries?: () => string[] }} [options]
 *   dts: where to write the types of go: imports (types.js), relative to
 *   Vite's root; gosfc.d.ts unless set, false for nowhere.
 *   serverOnly: whether a JavaScript or TypeScript file runs on the server
 *   only (such as Astro's endpoints and middleware), so that the browser's
 *   program starts without its go: imports.
 *   entries: files of the app that the scan of Vite's root does not find, as
 *   they are in a hidden directory.
 * @returns {import("vite").Plugin}
 */
export default function gosfc(options = {}) {
  /** @type {import("vite").ResolvedConfig} */
  let config;
  /** @type {import("vite").ViteDevServer | undefined} */
  let server;
  /** virtual id -> generated module */
  const modules = new Map();
  /** environment + "\0" + Go module directory -> the program of its Go */
  const programs = new Map();
  /** program -> import path -> virtual id of the package's module */
  const programIds = new Map();
  /** .go file, or file one embeds -> .vue / .astro files, JS modules importing
   * go: and ids of client scripts of .astro files whose Go code depends on it */
  const goDependents = new Map();
  /** environment -> the module an import of a file is, in a build (scanGoModule) */
  const resolvers = new Map();

  /** .vue file -> last successful compilation, keyed by its source */
  const compiled = new Map();

  const setModule = (id, code, map, pure = false, loaded = undefined) => modules.set(id, { code, map, pure, loaded });

  /**
   * The program of the Go module of file in the environment env, which
   * starts as the Go of the app the scan finds that runs there. Null when
   * the file is in no Go module.
   * @param {string} file
   * @param {"client" | "server"} env
   * @returns {GoProgram | null}
   */
  function programFor(file, env) {
    const mod = findGoModule(path.dirname(file));
    if (!mod) return null;
    const key = env + "\0" + mod.dir;
    let p = programs.get(key);
    if (!p) {
      const outDirs = [path.resolve(config.root, config.build.outDir)];
      const { entries, serverOnly } = options;
      p = new GoProgram(mod, () => scanGoModule(config.root, mod, outDirs, { env, serverOnly, resolve: resolvers.get(env), entries: entries?.() }), once() ? { divide: env === "client" } : undefined);
      programs.set(key, p);
      programIds.set(p, new Map());
    }
    return p;
  }
  /** Whether this is a build that reads each module once. */
  const once = () => config.command === "build" && !config.build.watch;
  /** The programs of the Go module at dir, in every environment. */
  const programsOf = (dir) => [...programs].filter(([k]) => k.slice(k.indexOf("\0") + 1) === dir).map(([, p]) => p);
  const idOf = (program, importPath) => programIds.get(program)?.get(importPath);

  // Adds the modules of a program's last compilation under their ids (see
  // the top of this file) and returns the ids of the modules that changed.
  function publish(program) {
    const o = program.outcome;
    /** @type {Set<string>} */
    const changed = new Set();
    if (!o || o.error) return changed;
    const n = [...programs.values()].indexOf(program);
    const suffix = n > 0 ? "." + n : "";
    const ids = programIds.get(program);
    const mods = program.serve();
    for (const m of mods) ids.set(m.importPath, GO_PREFIX + m.importPath + suffix + ".ts");
    for (const m of mods) {
      const code = m.code.replace(REL_IMPORTS, (all, lead, spec) => {
        const target = path.posix.join(path.posix.dirname(m.importPath), spec).replace(/\.ts$/, "");
        return lead + JSON.stringify(ids.get(target) ?? TREE_PREFIX + target + ".ts");
      });
      const id = ids.get(m.importPath);
      if (modules.get(id)?.code !== code) changed.add(id);
      setModule(id, code, m.map, m.pure, (name) => program.load(m, name));
    }
    for (const f of o.runtime) setModule(RT_PREFIX + f.file, f.code, null);
    writeGoTypes();
    if (server) {
      const t = Date.now();
      for (const id of changed) for (const mod of graphModules(id)) mod.graph.invalidateModule(mod.node, new Set(), t, true);
    }
    return changed;
  }

  // Writes the types of the go: imports of every program (types.js), once
  // there are any.
  function writeGoTypes() {
    const d = options.dts === undefined ? "gosfc.d.ts" : typeof options.dts === "function" ? options.dts() : options.dts;
    if (!d) return;
    const content = goImportTypes(programs.values());
    if (content) writeTypes(path.resolve(config.root, d), content);
  }

  /** The nodes of a module id in the module graphs of the dev server's environments. */
  function graphModules(id) {
    const out = [];
    for (const env of Object.values(server?.environments ?? {})) {
      const node = env.moduleGraph?.getModuleById(id);
      if (node) out.push({ graph: env.moduleGraph, node });
    }
    return out;
  }

  /**
   * Lowers a Go block with the rest of its program (compile.js's lower). A
   * compilation that changes modules the page already runs, other than the
   * block's own, reloads the page: those modules hold the state of the old
   * program.
   */
  async function lower(block, env) {
    const p = programFor(block.filename, env);
    try {
      return await p.lowerBlock(block);
    } finally {
      const own = idOf(p, block.importPath);
      const changed = [...publish(p)].filter((id) => id !== own);
      if (server && changed.some((id) => graphModules(id).length)) server.ws.send({ type: "full-reload" });
    }
  }
  /**
   * Leaves the blocks file no longer has out of its program (forget), or
   * the go: imports of a JavaScript module that no longer imports them
   * (imports), and compiles the program again without them, as a .go edit
   * does: what left no longer makes shared functions async or keeps methods.
   * A file has the same blocks and imports in every environment, so every
   * program of its Go module forgets them. A build keeps them, as it has
   * already read modules of the program.
   */
  async function forget(file, keep = new Set(), imports = false) {
    if (once()) return;
    const mod = findGoModule(path.dirname(file));
    for (const p of mod ? programsOf(mod.dir) : []) {
      if (!(imports ? p.forgetImports(file, keep) : p.forget(file, keep))) continue;
      p.invalidate();
      await p.compile().catch(() => {});
      const changed = publish(p);
      if (server && [...changed].some((id) => graphModules(id).length)) server.ws.send({ type: "full-reload" });
    }
  }
  // The go: imports of the modules an .astro file becomes: its component,
  // and its client scripts (file?astro&type=script&index=<n>&lang.ts).
  const astroImports = new Map();
  async function astroModuleImports(ctx, file, id, code, imports) {
    // In the browser the component is a stub: its server module says what
    // it imports and which scripts it renders.
    if (id === file && ctx.environment?.config?.consumer === "client") return;
    let mods = astroImports.get(file);
    if (!mods) astroImports.set(file, (mods = new Map()));
    mods.set(id, imports);
    if (id === file) {
      // The scripts the component no longer renders.
      for (const sub of mods.keys()) if (sub !== file && !code.includes(sub.slice(file.length))) mods.delete(sub);
    }
    await forget(file, new Set([...mods.values()].flat()), true);
  }
  /**
   * Watches the files the Go of id is compiled from: an edit then builds
   * again (vite build --watch) or updates id (dev).
   */
  function watchGo(ctx, goFiles, id) {
    for (const f of goFiles) {
      if (!goDependents.has(f)) goDependents.set(f, new Set());
      goDependents.get(f).add(id);
      ctx.addWatchFile?.(f);
    }
  }

  /**
   * Takes files that were edited, or are new or gone: compiles again the
   * programs they may be part of, and invalidates what depends on them.
   * @param {string[]} files
   * @returns {Promise<{ ids: Set<string>, changed: boolean }>} the ids to
   *   update, and whether a page is out of date: a module it loaded changed,
   *   or an error came or went
   */
  async function goChanged(files, timestamp = Date.now()) {
    const errors = (o) => JSON.stringify([o?.error, [...(o?.failed ?? [])]]);
    // What a program lacks may be a new package.
    const mayFix = (o) => (!o || o.error || o.failed.size) && files.some((f) => f.endsWith(".go"));
    const affected = new Set();
    const ids = new Set();
    let changed = false;
    const reading = [...programs.values()].filter((p) => {
      const read = p.filesWith(files);
      for (const f of read) affected.add(f);
      return read.length || mayFix(p.outcome);
    });
    const before = reading.map((p) => errors(p.outcome));
    for (const p of reading) p.invalidate();
    await Promise.all(reading.map((p) => p.compile().catch(() => {})));
    for (const [i, p] of reading.entries()) {
      for (const id of publish(p)) ids.add(id);
      changed ||= errors(p.outcome) !== before[i];
    }
    changed ||= [...ids].some((id) => graphModules(id).length);
    for (const [f, dependents] of goDependents) {
      if (!affected.has(f)) continue;
      for (const id of dependents) {
        ids.add(id);
        dropCompiled(id);
        for (const mod of graphModules(id)) mod.graph.invalidateModule(mod.node, new Set(), timestamp, true);
      }
    }
    return { ids, changed };
  }

  /** Files that came or went, until goMoved takes them. @type {Set<string>} */
  const moved = new Set();
  /**
   * Takes a file that came or went in the dev server, with the others of the
   * same moment (a checkout): the page reloads if they change it.
   */
  async function goMoved(file) {
    moved.add(file);
    if (moved.size > 1) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const files = [...moved];
    moved.clear();
    if ((await goChanged(files)).changed) server.ws.send({ type: "full-reload" });
  }

  // A compilation is reused while the .vue source and the files its Go was
  // built from are unchanged.
  async function compile(code, id, env) {
    const key = env + "\0" + id;
    const c = compiled.get(key);
    if (c && c.code === code && (!c.result || c.stamp === goStamp(c.result.goFiles))) return c.result;
    const blocks = new Set();
    const result = await compileSfc(code, id, { root: config.root, lower: (b) => (blocks.add(b.importPath), lower(b, env)) });
    compiled.set(key, { code, result, stamp: result ? goStamp(result.goFiles) : "" });
    await forget(id, blocks);
    return result;
  }

  // The same for .astro files and their client scripts (keyed by virtual id,
  // and the environment for the scripts).
  const astroCompiled = new Map();
  /** Forgets the compilations of a file or a script's id, in every environment. */
  const dropCompiled = (id) => {
    for (const k of [id, "client\0" + id, "server\0" + id]) {
      compiled.delete(k);
      astroCompiled.delete(k);
    }
  };
  /**
   * @template T
   * @param {string} key
   * @param {string} code
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  // A compilation of an .astro file is reused while the file and its .go
  // files are unchanged and its blocks are still in the program (a block
  // removed and then restored as it was has to be lowered again).
  async function cached(key, file, code, fn, env) {
    const c = astroCompiled.get(key);
    const live = (r) => (r.blocks ?? []).every((b) => programFor(file, env)?.blocks.has(b));
    if (c && c.code === code && (!c.result || (c.stamp === goStamp(c.result.goFiles) && live(c.result)))) return c.result;
    const result = await fn();
    astroCompiled.set(key, { code, result, stamp: result ? goStamp(result.goFiles) : "" });
    return result;
  }
  // register for compileAstro: the id of a block's package in the program of
  // the .astro file.
  const register = (file, env) => (importPath) => idOf(programFor(file, env), importPath);
  // The frontmatter of an .astro file runs on the server only.
  async function compileAstroFile(code, id) {
    const env = "server";
    const result = await cached(id, id, code, () => compileAstro(code, id, { root: config.root, register: register(id, env), lower: (b) => lower(b, env) }), env);
    // The blocks removed from the file leave the program.
    await forget(id, new Set(result?.blocks ?? []));
    return result;
  }

  /**
   * Reports the error e of compiling the Go of id, a GosfcError at its .vue /
   * .astro position. An edit of the files it is compiled from may fix it.
   */
  function fail(ctx, e, id) {
    watchGo(ctx, e?.goFiles ?? [], id);
    if (e && e.name === "GosfcError") {
      ctx.error({ message: e.message, id: e.id, loc: e.loc, frame: e.frame, plugin: "gosfc" });
    }
    throw e;
  }

  /** import path + "\0" + importer -> stamp of the .go files it was compiled from */
  const jsCompiled = new Map();
  // Compiles a Go package imported from JavaScript or TypeScript (`import {
  // F } from "go:<import path>"` in a .js, .ts or .astro module) rather than
  // from a Go block, in the program of the importing file's Go module.
  async function compileImport(importPath, importer, ctx) {
    const env = envOf(ctx);
    const key = env + "\0" + importPath + "\0" + importer;
    const c = jsCompiled.get(key);
    const p = programFor(importer, env);
    // Reused while the program still counts the import (a module that
    // dropped it and imports it again registers it again).
    if (c && c.stamp === goStamp(c.goFiles) && p?.importers.get(importPath)?.has(path.resolve(importer))) return;
    if (!p) throw new Error(`gosfc: no go.mod found for ${importer}, which imports go:${importPath}`);
    let result;
    try {
      result = await p.lowerImport(importPath, importer);
    } catch (e) {
      watchGo(ctx, e.goFiles ?? [], importer);
      throw e;
    } finally {
      publish(p);
    }
    jsCompiled.set(key, { goFiles: result.goFiles, stamp: goStamp(result.goFiles) });
    watchGo(ctx, result.goFiles, importer);
  }

  return {
    name: "gosfc",
    enforce: "pre",

    // Vite's dependency scanner reads <script> blocks of .vue files as
    // JavaScript. A Go block only needs `vue` at run time (through the
    // bridge), so the scanner is shown that instead of Go source.
    config() {
      return {
        optimizeDeps: {
          include: ["vue"],
          rolldownOptions: {
            plugins: [
              {
                name: "gosfc:scan",
                load: {
                  filter: { id: /\.(?:vue|astro)$/ },
                  handler(id) {
                    const code = readFileSync(id, "utf8");
                    if (id.endsWith(".astro")) return mayHaveGoAstro(code) ? scanAstro(code) : null;
                    return mayHaveGoSetup(code) ? 'import "vue";\nexport default {};\n' : null;
                  },
                },
              },
            ],
          },
        },
      };
    },

    configResolved(c) {
      config = c;
    },

    configureServer(s) {
      server = s;
    },

    buildStart() {
      if (config.command !== "build") return;
      resolvers.set(envOf(this), async (spec, importer) => {
        const m = await this.resolve(spec, importer);
        return m && !m.external ? m.id : null;
      });
    },

    buildEnd() {
      for (const p of programs.values()) p.loaded.delete(this.environment?.name);
    },

    async resolveId(source, importer) {
      if (RUNTIME_FILES.has(source)) return source;
      if (parseAstroScriptId(source)) return source;
      if (source.startsWith("go:")) {
        const importPath = source.slice(3);
        // The glue of a .vue file imports the package its transform just
        // compiled from its Go block. Any other import gets the package
        // compiled here, in the Go module of the importing file.
        const file = importer?.split("?")[0];
        const p = file && programFor(file, envOf(this));
        if (file && !file.startsWith(PREFIX) && !file.startsWith("\0") && !(file.endsWith(".vue") && p?.blocks.has(importPath))) {
          await compileImport(importPath, file, this);
        }
        const id = p && idOf(p, importPath);
        if (!id) {
          this.error(`gosfc: Go package ${importPath} was not compiled; import it from <script setup lang="go"> or from a module inside a Go module`);
        }
        return id;
      }
      // goesm's imports between packages, rewritten by publish.
      if (source.startsWith(TREE_PREFIX) && modules.has(source)) return source;
      // A file a //goesm:import directive imports (goesm.js made it absolute).
      // On Windows goesm writes it with backslashes; Vite's ids use slashes,
      // and a .vue under another id loses its <style> in Astro's CSS.
      if (importer?.startsWith(TREE_PREFIX) && path.isAbsolute(source)) return source.split(path.sep).join("/");
      if (importer?.startsWith(TREE_PREFIX) && (source.startsWith("./") || source.startsWith("../"))) {
        const rel = path.posix.join(path.posix.dirname(importer.slice(TREE_PREFIX.length)), source);
        return TREE_PREFIX + (rel.endsWith(".ts") ? rel : rel + ".ts");
      }
      return null;
    },

    async load(id) {
      if (RUNTIME_FILES.has(id)) return readFileSync(RUNTIME_FILES.get(id), "utf8");
      const script = parseAstroScriptId(id);
      if (script) {
        let code;
        try {
          code = readFileSync(script.file, "utf8");
        } catch {
          return null;
        }
        let result;
        try {
          const env = envOf(this);
          result = await cached(env + "\0" + id, script.file, code, () => compileAstroScript(script.file, script.index, { root: config.root, code, register: register(script.file, env), lower: (b) => lower(b, env) }), env);
        } catch (e) {
          fail(this, e, id);
        }
        this.addWatchFile(script.file);
        watchGo(this, result.goFiles, id);
        return { code: result.code, map: null };
      }
      if (id.endsWith(".astro") && !id.includes("?") && !id.startsWith("\0")) {
        // Astro replaces .astro modules with a stub in the browser; their Go
        // runs on the server only.
        if (this.environment?.config?.consumer === "client") return null;
        let code;
        try {
          code = readFileSync(id, "utf8");
        } catch {
          return null;
        }
        if (!mayHaveGoAstro(code)) {
          await forget(id);
          return null;
        }
        let result;
        try {
          result = await compileAstroFile(code, id);
        } catch (e) {
          fail(this, e, id);
        }
        if (!result) return null;
        watchGo(this, result.goFiles, id);
        return { code: result.code, map: result.map };
      }
      if (!id.startsWith(PREFIX)) return null;
      const m = modules.get(id);
      if (!m) return null;
      m.loaded?.(this.environment?.name);
      // Unused, a pure module is left out, with what it would run.
      return { code: m.code, map: m.map, ...(m.pure && { moduleSideEffects: false }) };
    },

    async transform(code, id) {
      const file = id.split("?")[0];
      if (!file.endsWith(".vue") && !id.startsWith(PREFIX) && !id.startsWith("\0")) {
        // A JS / TS / Astro module importing Go packages: compile them now,
        // so that the .go files they come from are watched on behalf of this
        // module (an edit then reloads it). The packages a module no longer
        // imports leave the program.
        const imports = goImports(code);
        for (const i of imports) await compileImport(i, file, this);
        if (file.endsWith(".astro")) await astroModuleImports(this, file, id, code, imports);
        else if (id === file) await forget(file, new Set(imports), true);
        if (imports.length) return null;
      }
      const vueFile = vueMainFile(id);
      if (!vueFile) return null;
      // Its TypeScript or JavaScript <script> may import Go too.
      const imports = vueGoImports(code, vueFile);
      for (const i of imports) await compileImport(i, vueFile, this);
      await forget(vueFile, new Set(imports), true);
      if (!mayHaveGoSetup(code)) {
        // A component whose Go block was removed.
        dropCompiled(vueFile);
        await forget(vueFile);
        return null;
      }
      let result;
      try {
        result = await compile(code, vueFile, envOf(this));
      } catch (e) {
        fail(this, e, vueFile);
      }
      if (!result) return null;
      watchGo(this, result.goFiles, vueFile);
      return { code: result.code, map: result.map };
    },

    // HMR stays @vitejs/plugin-vue's. It re-reads a changed .vue file through
    // ctx.read() and compares the old and new descriptors to decide between
    // re-rendering and reloading the component. gosfc runs before it and makes
    // read() return the compiled SFC, so plugin-vue compares Vue code (a
    // template-only edit re-renders, a Go edit reloads) instead of failing on
    // Go source.
    //
    // A change to a .go file compiles the program again; the modules that
    // changed go through Vite's HMR to the components importing them, which
    // plugin-vue reloads.
    //
    // Astro's HMR compares the old and new source of an .astro file (to update
    // styles only when only styles changed); it is shown the rewritten source
    // too. A .go edit invalidates the .astro files and client scripts using
    // the package.
    // A deleted file's Go blocks and go: imports leave the program. Vite's
    // HMR passes on edits only: a .go file that is new or gone is taken here,
    // once for all environments.
    async watchChange(id, change) {
      if (change.event === "delete") {
        dropCompiled(id);
        astroImports.delete(id);
        await forget(id);
        await forget(id, new Set(), true);
      }
      if (server && change.event !== "update" && envOf(this) === "client") await goMoved(path.resolve(id));
    },

    async handleHotUpdate(ctx) {
      if (ctx.file.endsWith(".astro")) {
        const read = ctx.read;
        ctx.read = async () => {
          const raw = await read();
          if (!mayHaveGoAstro(raw)) return raw;
          try {
            return (await compileAstroFile(raw, ctx.file))?.code ?? raw;
          } catch {
            return raw; // the error is reported when the file is loaded again
          }
        };
        return;
      }
      if (ctx.file.endsWith(".vue")) {
        const read = ctx.read;
        ctx.read = async () => {
          const raw = await read();
          if (!mayHaveGoSetup(raw)) return raw;
          try {
            // plugin-vue's HMR is the browser's.
            return (await compile(raw, ctx.file, "client"))?.code ?? raw;
          } catch {
            // The error is reported when the component is requested again.
            return placeholderSfc(raw, ctx.file);
          }
        };
        return;
      }
      // The programs reading the file, a .go file or one that Go embeds,
      // compile again; their changed modules and the components using them
      // are updated through Vite's HMR.
      const file = path.resolve(ctx.file);
      if (!file.endsWith(".go") && ![...programs.values()].some((p) => p.goFiles.includes(file))) return;
      const { ids } = await goChanged([file], ctx.timestamp);
      const mods = [...ids].map((id) => server.moduleGraph.getModuleById(id)).filter(Boolean);
      return mods.length ? [...ctx.modules, ...mods] : undefined;
    },
  };
}

export { compileAstro, compileSfc, goPrerender } from "./compile.js";
export { PLACEHOLDER as GO_TYPES_PLACEHOLDER, scanGoImportTypes, writeTypes } from "./types.js";
