// The Go of an app as one goesm program.
//
// Every Go block of the app (the <script setup lang="go"> of each .vue file,
// the Go frontmatter and Go scripts of each .astro file) and every package a
// JavaScript module imports with go: is an entry of one goesm program per Go
// module, as the packages of one binary are in Go. The code goesm emits for a
// package depends on the whole program (which methods are called through
// interfaces, which function values block), so separate programs would each
// emit, and run, their own copy of a package the components share, and with
// it their own copy of its state. One program lowers each package once: a
// package-level vue.Ref is one Ref for every component. The plugin keeps one
// program per environment (index.js): the browser and the server run their
// own copies anyway, and the browser's program leaves out the Go only the
// server runs, which would otherwise change the code of the packages they
// share (keep methods, keep tables a server-only call needs).
//
// The program starts with the blocks and go: imports a scan of the app finds
// (scanGoModule in compile.js), so that the first compilation is already the
// whole program, and follows the blocks as they are edited. A block whose Go
// does not compile is left out of the program, and its error is reported for
// its file only; an error in a .go file is every block's error.
//
// In a build, the bundler reads modules while it still finds components. What
// joins the program after its first compilation, as the scan did not see it,
// leaves the modules read as they are, and is an error if they would have to
// be others for it (tooLate). A build for the browser makes chunks of the
// app, and goesm divides the modules of the packages for them between the
// entries that use each declaration (emitTS): the first compilation's
// division stays (serve).

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { GosfcError, withFrame } from "./errors.js";
import { emitTS, goSources, isPartOf } from "./goesm.js";
import { goStamp, goTool } from "./gomod.js";

/**
 * A Go block made a Go package by gosfc synth (synthBlock in compile.js).
 * @typedef {{
 *   importPath: string,                      // of the synthetic package
 *   pattern: string,                         // its directory, relative to the module, for goesm
 *   synthDir: string,                        // its directory, which exists only in the overlay
 *   go: string,                              // its source
 *   filename: string,                        // the .vue or .astro file
 *   code: string,                            // the file's source
 *   lines: [number, number],                 // the lines of the block in the file
 *   tagPos: { line: number, column: number }, // the tag or fence that opens the block
 *   root: string,
 *   synth: any,
 * }} GoBlock
 * @typedef {import("./goesm.js").GoModuleOutput} GoModuleOutput
 * @typedef {import("./goesm.js").RuntimeFile} RuntimeFile
 * @typedef {import("./goesm.js").GoDiagnostic} GoDiagnostic
 * @typedef {{ modules: GoModuleOutput[], runtime: RuntimeFile[], goFiles: string[] }} Lowered
 * @typedef {Lowered & { key: string | null, failed: Map<string, GoDiagnostic[]>, error: GoDiagnostic[] | null }} Outcome
 */

export class GoProgram {
  /**
   * @param {import("./gomod.js").GoModule} mod
   * @param {() => Promise<{ blocks: GoBlock[], imports: [string, string][] }>} [scan] the blocks and the imports (import path, importing file) to start with
   * @param {{ divide: boolean }} [once] for a build that reads each module once, and whether to serve the modules divided between the entries
   */
  constructor(mod, scan, once) {
    this.mod = mod;
    this.once = once;
    /**
     * Of a build that reads each module once, the first compilation: the
     * divided modules if it has any, the code of the whole ones by import
     * path, and the entries: the import path of each block with its Go, and
     * the packages imported from JavaScript.
     * @type {{ parts?: GoModuleOutput[], whole: Map<string, string>, blocks: Map<string, string>, imports: string[], served: boolean } | null}
     */
    this.first = null;
    /**
     * The modules the builds that are still reading them have: the name of
     * the environment -> import path -> code.
     * @type {Map<string | undefined, Map<string, string>>}
     */
    this.loaded = new Map();
    /** @type {Map<string, GoBlock>} import path -> block */
    this.blocks = new Map();
    /** @type {Map<string, Set<string>>} package imported from JavaScript -> the files importing it */
    this.importers = new Map();
    /** @type {Outcome | null} */
    this.outcome = null;
    /** How often a .go file changed (invalidate). */
    this.edits = 0;
    /** The user's packages of the last compilation (goSources). @type {Awaited<ReturnType<typeof goSources>>} */
    this.sources = new Map();
    this.queue = Promise.resolve();
    this.ready = Promise.resolve(scan?.()).then((found) => {
      for (const b of found?.blocks ?? []) if (!this.blocks.has(b.importPath)) this.blocks.set(b.importPath, b);
      for (const [i, file] of found?.imports ?? []) this.addImport(i, file);
    });
    this.ready.catch(() => {}); // thrown by what waits for it
  }

  /** The files of the user's packages the last compilation read, and go.mod and go.sum. */
  get goFiles() {
    return this.outcome?.goFiles ?? [];
  }

  /**
   * The files of goFiles that are changed, or in a package of which one of
   * changed is or was part.
   * @param {string[]} changed files that were edited, or are new or gone
   */
  filesWith(changed) {
    const packages = [...this.sources.values()].filter((s) => changed.some((f) => isPartOf(f, s)));
    return [...this.goFiles.filter((f) => changed.includes(f)), ...packages.flatMap((s) => s.files)];
  }

  /**
   * Lowers the program with block in it (replacing an earlier version of the
   * block). Throws the block's own errors, or the program's.
   * @param {GoBlock} block
   * @returns {Promise<Lowered>}
   */
  async lowerBlock(block) {
    await this.ready;
    // Two files whose names differ only in what a package name cannot hold
    // (Foo-Bar.vue, foo_bar.vue) would be one package.
    const other = this.blocks.get(block.importPath);
    if (other && path.resolve(other.filename) !== path.resolve(block.filename) && existsSync(other.filename)) {
      const pkg = block.importPath.slice(block.importPath.lastIndexOf("/") + 1);
      throw blockError(block, [{ message: `${path.basename(block.filename)} and ${path.basename(other.filename)} would both be Go package ${pkg}; rename one of them` }]);
    }
    this.blocks.set(block.importPath, block);
    const o = await this.compile();
    const own = o.failed.get(block.importPath) ?? o.error;
    if (own) throw Object.assign(blockError(block, own), { goFiles: this.goFilesOf(block.importPath) });
    const late = this.tooLate(block.importPath);
    if (late) throw blockError(block, [{ message: `gosfc finds this Go too late: ${late}` }]);
    return { modules: o.modules, runtime: o.runtime, goFiles: this.goFilesOf(block.importPath) };
  }

  /**
   * Lowers the program with the package importPath, imported from the
   * JavaScript module importer, among its entries.
   * @param {string} importPath
   * @param {string} importer
   * @returns {Promise<Lowered>}
   */
  async lowerImport(importPath, importer) {
    await this.ready;
    this.addImport(importPath, importer);
    const o = await this.compile();
    if (o.error) {
      const lines = o.error.map((d) => {
        const at = d.file ? `${d.file}${d.line ? `:${d.line}:${d.column ?? 1}` : ""}: ` : "";
        return at + d.message + (d.layer ? ` [${d.layer}]` : "");
      });
      throw Object.assign(new Error(`gosfc: compiling go:${importPath} (imported by ${importer}) failed:\n${lines.join("\n")}`), { goFiles: this.goFilesOf(importPath) });
    }
    const late = this.tooLate(importPath, true);
    if (late) throw new Error(`gosfc: ${importer} imports go:${importPath}, which gosfc finds too late: ${late}`);
    return { modules: o.modules, runtime: o.runtime, goFiles: this.goFilesOf(importPath) };
  }

  /**
   * The modules to serve after a compilation: its modules, or in a divided
   * program first the divided ones, which stay, and then the modules of the
   * packages that joined. These are whole, and import a divided package
   * through a module that exports what all its parts do.
   * @returns {GoModuleOutput[]}
   */
  serve() {
    const { modules } = this.outcome;
    if (!this.first?.parts) return modules;
    const { parts, served } = this.first;
    this.first.served = true;
    if (!served) return parts;
    /** @type {Map<string, GoModuleOutput>} */
    const all = new Map();
    const joined = modules
      .filter((m) => this.joined(m.importPath))
      .map((m) => ({
        ...m,
        code: m.code.replace(/^(import \* as [\w$]+ from "([^"\n]+))\.ts";$/gm, (line, lead, spec) => {
          const target = path.posix.join(path.posix.dirname(m.importPath), spec);
          const of = parts.filter((p) => p.importPath === target || p.importPath.startsWith(target + "$"));
          if (of.length < 2 || this.joined(target)) return line;
          const code = of.map((p) => `export * from "./${path.posix.basename(p.importPath)}.ts";\n`).join("");
          all.set(target, { importPath: target + "$all", code, map: null, pure: true });
          return `${lead}$all.ts";`;
        }),
      }));
    return [...joined, ...all.values()];
  }

  /**
   * Records that the build of an environment has read the module m.
   * @param {GoModuleOutput} m
   * @param {string | undefined} name the environment's
   */
  load(m, name) {
    if (!this.once) return;
    if (!this.loaded.has(name)) this.loaded.set(name, new Map());
    this.loaded.get(name).set(m.importPath, m.code);
  }

  /**
   * Whether the package importPath joined the program after its first
   * compilation, or is a block whose Go is not what was compiled then.
   * @param {string} importPath
   */
  joined(importPath) {
    const { whole, blocks } = this.first;
    const block = this.blocks.get(importPath);
    return block ? blocks.get(importPath) !== block.go : !whole.has(importPath);
  }

  /**
   * Why the package importPath, a block or, with js, one that JavaScript
   * imports, cannot join the program of a build after its first compilation:
   * modules the bundler has, or in a divided program is to have, would have
   * to be others with it, such as one that keeps a method the package calls.
   * Undefined if it can, or was there from the start.
   * @param {string} importPath
   * @param {boolean} [js]
   */
  tooLate(importPath, js) {
    if (!this.first) return undefined;
    const { parts, whole, imports } = this.first;
    const joined = this.joined(importPath);
    // The modules of a package only Go imported have Go's own functions, not
    // those JavaScript can call.
    const exported = js && !imports.includes(importPath);
    let changed = [];
    if (parts) {
      if (joined) changed = this.outcome.modules.filter((m) => !this.joined(m.importPath) && whole.get(m.importPath) !== m.code).map((m) => m.importPath);
      else if (exported) changed = [importPath];
    } else if (joined || exported) {
      const loaded = [...this.loaded.values()];
      changed = this.outcome.modules.filter((m) => loaded.some((l) => (l.get(m.importPath) ?? m.code) !== m.code)).map((m) => m.importPath);
    }
    if (!changed.length) return undefined;
    changed.reverse(); // the packages of the app come after those they import
    const list = changed.slice(0, 3).join(", ") + (changed.length > 3 ? ` and ${changed.length - 3} more` : "");
    return `the Go of the app is already compiled, and ${list} would be compiled differently with it. Import it, with a path that is not computed, in a file below Vite's root, or name its file in the plugin's entries option.`;
  }

  /**
   * Leaves out the blocks of file other than those in keep: its Go block
   * was removed, or the file was. Reports whether any was left out. (A scan
   * still running reads the file as it is now.)
   * @param {string} file
   * @param {Set<string>} keep import paths of its blocks still in it
   */
  forget(file, keep) {
    const abs = path.resolve(file);
    let any = false;
    for (const [importPath, b] of this.blocks) {
      if (path.resolve(b.filename) === abs && !keep.has(importPath)) {
        this.blocks.delete(importPath);
        any = true;
      }
    }
    return any;
  }

  /** The packages imported from JavaScript. */
  get imports() {
    return [...this.importers.keys()];
  }

  /** @param {string} importPath @param {string} file */
  addImport(importPath, file) {
    if (!this.importers.has(importPath)) this.importers.set(importPath, new Set());
    this.importers.get(importPath).add(path.resolve(file));
  }

  /**
   * Leaves out the go: imports of the JavaScript module file other than
   * those in keep; a package no module imports any more leaves the program.
   * Reports whether one did.
   * @param {string} file
   * @param {Set<string>} keep
   */
  forgetImports(file, keep) {
    const abs = path.resolve(file);
    let any = false;
    for (const [importPath, files] of this.importers) {
      if (keep.has(importPath) || !files.delete(abs) || files.size) continue;
      this.importers.delete(importPath);
      any = true;
    }
    return any;
  }

  /** Makes the next lowering compile again (a .go file changed). */
  invalidate() {
    this.edits++;
    if (this.outcome) this.outcome.key = null;
  }

  /** @returns {Promise<Outcome>} */
  compile() {
    const p = this.queue.then(() => this.compileNow());
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * What the program is compiled from: its blocks, its imports and the files
   * it read.
   * @param {string} stamp of the files (goStamp)
   * @param {Map<string, GoBlock>} [blocks]
   * @param {string[]} [imports]
   */
  key(stamp, blocks = this.blocks, imports = this.imports) {
    const h = createHash("sha256");
    for (const b of [...blocks.values()].sort((a, b) => (a.importPath < b.importPath ? -1 : 1))) h.update(b.importPath + "\0" + b.go + "\0");
    for (const i of [...imports].sort()) h.update(i + "\0");
    h.update(stamp);
    return h.digest("hex");
  }

  /** @returns {Promise<Outcome>} */
  async compileNow() {
    if (this.outcome?.key && this.outcome.key === this.key(goStamp(this.outcome.goFiles))) return this.outcome;
    const goesm = await goTool(this.mod.dir, "goesm");
    // What this compilation starts with: what joins or changes while it runs
    // is for the next one, which has another key.
    const blocks = new Map(this.blocks);
    const imports = this.imports;
    const edits = this.edits;
    /** @param {Map<string, GoBlock>} blocks */
    const input = (blocks) => {
      const bs = [...blocks.values()];
      return {
        moduleDir: this.mod.dir,
        overlay: Object.fromEntries(bs.map((b) => [path.join(b.synthDir, "setup.go"), b.go])),
        patterns: [...bs.map((b) => b.pattern), ...imports],
      };
    };
    // The files the program is compiled from, with those of the blocks that
    // fail: what such a block lacks may be added to one of them.
    const listed = (blocks.size || imports.length ? goSources(input(blocks)) : Promise.resolve(new Map())).then((sources) => {
      const goFiles = [...["go.mod", "go.sum"].map((f) => path.join(this.mod.dir, f)), ...new Set([...sources.values()].flatMap((p) => p.files))];
      return { sources, goFiles, stamp: goStamp(goFiles) };
    });
    listed.catch(() => {}); // thrown by done
    /** @param {Omit<Outcome, "key" | "goFiles">} o */
    const done = async (o) => {
      const { sources, goFiles, stamp } = await listed.catch((e) => {
        // What go list cannot load, such as a go.mod with errors, goesm reports.
        if (o.error) return { sources: this.sources, goFiles: this.goFiles, stamp: "" };
        throw e;
      });
      this.sources = sources;
      // Not kept, so that the next lowering compiles again: an error of the
      // whole program, what an edit overtook, and a program lacking a package,
      // whose directory is not known.
      const lacks = [...sources].some(([p, s]) => !s.files.length && !blocks.has(p));
      const keep = !o.error && !lacks && this.edits === edits;
      this.outcome = { ...o, goFiles, key: keep ? this.key(stamp, blocks, imports) : null };
      return this.outcome;
    };
    const active = new Map(blocks);
    /** @type {Map<string, GoDiagnostic[]>} */
    const failed = new Map();
    for (;;) {
      if (!active.size && !imports.length) return done({ modules: [], runtime: [], failed, error: null });
      const res = await emitTS({ goesm, ...input(active), parts: this.once?.divide && !this.first });
      if (!res.ok && res.diagnostics.some((d) => /expected exactly one package/.test(d.message))) {
        // goesm before v0.0.1-beta.5 lowers one package at a time.
        res.diagnostics = [{ message: "gosfc needs goesm v0.0.1-beta.5 or newer, which builds several packages as one program: go get -tool github.com/goesm-dev/goesm/cmd/goesm@latest" }];
      }
      if (res.ok) {
        if (this.once) this.first ??= { parts: res.parts, whole: new Map(res.modules.map((m) => [m.importPath, m.code])), blocks: new Map([...active].map(([p, b]) => [p, b.go])), imports, served: false };
        return done({ modules: res.modules, runtime: res.runtime, failed, error: null });
      }
      // The errors of blocks leave those blocks out; any other error is the
      // whole program's.
      const byBlock = new Map();
      let general = false;
      for (const d of res.diagnostics) {
        const b = d.file && blockOf([...active.values()], d);
        if (!b) {
          general = true;
          break;
        }
        if (!byBlock.has(b.importPath)) byBlock.set(b.importPath, []);
        byBlock.get(b.importPath).push(d);
      }
      if (general || !byBlock.size) return done({ modules: [], runtime: [], failed, error: res.diagnostics });
      for (const [p, ds] of byBlock) {
        failed.set(p, ds);
        active.delete(p);
      }
    }
  }

  /**
   * The files the user's package importPath is compiled from, with those of
   * the packages it imports: a change to one of them changes what the
   * package does.
   * @param {string} importPath
   * @returns {string[]}
   */
  goFilesOf(importPath) {
    const files = new Set();
    const seen = new Set([importPath]);
    for (const p of seen) {
      const src = this.sources.get(p);
      for (const f of src?.files ?? []) files.add(f);
      for (const i of src?.imports ?? []) seen.add(i);
    }
    return [...files];
  }
}

/** The block a diagnostic is in: by its file and lines (an .astro file has several blocks). */
function blockOf(blocks, d) {
  const inFile = blocks.filter((b) => d.file === b.filename || d.file.startsWith(b.synthDir + path.sep));
  if (inFile.length <= 1) return inFile[0];
  return inFile.find((b) => d.line && d.line >= b.lines[0] && d.line <= b.lines[1]) ?? inFile[0];
}

/**
 * The diagnostics of a block, or of the program, at their .vue / .astro
 * positions. A diagnostic without a position is reported at the block's tag.
 * @param {GoBlock} block
 * @param {GoDiagnostic[]} diags
 */
function blockError(block, diags) {
  return new GosfcError(
    diags.map((d) => {
      const file = d.file && !d.file.startsWith(block.synthDir) ? d.file : block.filename;
      const pos = d.file && d.line ? { line: d.line, column: d.column ?? 1 } : block.tagPos;
      const message = d.layer ? `${d.message} [${d.layer}]` : d.message;
      return file === block.filename ? withFrame({ file, ...pos, message }, block.code) : { file, ...pos, message };
    }),
    block.root,
  );
}
