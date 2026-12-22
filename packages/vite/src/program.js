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
// A build for the browser makes chunks of the app, and goesm divides the
// modules of the packages for them between the entries that use each
// declaration (emitTS). That is done once, in the first compilation: the
// bundler reads modules while it still finds components, so what joins the
// program later, as the scan did not see it, leaves them as they are (serve),
// and is an error if they would have to be others for it (tooLate).

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { GosfcError, withFrame } from "./errors.js";
import { emitTS } from "./goesm.js";
import { goTool, readOnlyGoDirs } from "./gomod.js";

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
   * @param {boolean} [divide] whether to serve the modules divided between the entries
   */
  constructor(mod, scan, divide = false) {
    this.mod = mod;
    this.divide = divide;
    /**
     * The divided modules of the first compilation, the code of its whole
     * ones by import path, and its entries: the import path of each block with
     * its Go, and the packages imported from JavaScript. Null in a program
     * that is not divided.
     * @type {{ parts: GoModuleOutput[], whole: Map<string, string>, blocks: Map<string, string>, imports: string[], served: boolean } | null}
     */
    this.divided = null;
    /** @type {Map<string, GoBlock>} import path -> block */
    this.blocks = new Map();
    /** @type {Map<string, Set<string>>} package imported from JavaScript -> the files importing it */
    this.importers = new Map();
    /** @type {Outcome | null} */
    this.outcome = null;
    /** How often a .go file changed (invalidate). */
    this.edits = 0;
    /** @type {Map<string, string[]>} import path -> goFilesOf */
    this.closures = new Map();
    this.queue = Promise.resolve();
    this.ready = Promise.resolve(scan?.()).then((found) => {
      for (const b of found?.blocks ?? []) if (!this.blocks.has(b.importPath)) this.blocks.set(b.importPath, b);
      for (const [i, file] of found?.imports ?? []) this.addImport(i, file);
    });
    this.ready.catch(() => {}); // thrown by what waits for it
  }

  /** The .go files of the last compilation, to watch. */
  get goFiles() {
    return this.outcome?.goFiles ?? [];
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
    if (own) throw blockError(block, own);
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
      throw new Error(`gosfc: compiling go:${importPath} (imported by ${importer}) failed:\n${lines.join("\n")}`);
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
    if (!this.divided) return modules;
    const { parts, served } = this.divided;
    this.divided.served = true;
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
   * Whether the package importPath joined a divided program after its first
   * compilation, or is a block whose Go is not what was compiled then.
   * @param {string} importPath
   */
  joined(importPath) {
    const { parts, blocks } = this.divided;
    const block = this.blocks.get(importPath);
    return block ? blocks.get(importPath) !== block.go : !parts.some((m) => m.importPath === importPath);
  }

  /**
   * Why the package importPath, a block or, with js, one that JavaScript
   * imports, cannot join a divided program after its first compilation: the
   * modules served would have to be others with it, such as one that keeps a
   * method the package calls. Undefined if it can, or was there from the
   * start.
   * @param {string} importPath
   * @param {boolean} [js]
   */
  tooLate(importPath, js) {
    if (!this.divided) return undefined;
    const { whole, imports } = this.divided;
    let changed = [];
    if (this.joined(importPath)) changed = this.outcome.modules.filter((m) => !this.joined(m.importPath) && whole.get(m.importPath) !== m.code).map((m) => m.importPath);
    // The modules of a package only Go imports have Go's own functions, not
    // those JavaScript can call.
    else if (js && !imports.includes(importPath)) changed = [importPath];
    if (!changed.length) return undefined;
    changed.reverse(); // the packages of the app come after those they import
    const list = changed.slice(0, 3).join(", ") + (changed.length > 3 ? ` and ${changed.length - 3} more` : "");
    return `the Go of the app is already compiled, and ${list} would be compiled differently with it. Import it, with a path that is not computed, in a file below Vite's root.`;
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
   * What the program is compiled from: its blocks, its imports and the .go files it read.
   * @param {string[]} goFiles
   * @param {Map<string, GoBlock>} [blocks]
   * @param {string[]} [imports]
   */
  key(goFiles, blocks = this.blocks, imports = this.imports) {
    const h = createHash("sha256");
    for (const b of [...blocks.values()].sort((a, b) => (a.importPath < b.importPath ? -1 : 1))) h.update(b.importPath + "\0" + b.go + "\0");
    for (const i of [...imports].sort()) h.update(i + "\0");
    h.update(goFiles.map((f) => (existsSync(f) ? statSync(f).mtimeMs : 0)).join(","));
    return h.digest("hex");
  }

  /** @returns {Promise<Outcome>} */
  async compileNow() {
    if (this.outcome?.key && this.outcome.key === this.key(this.outcome.goFiles)) return this.outcome;
    const goesm = await goTool(this.mod.dir, "goesm");
    // What this compilation starts with: what joins or changes while it runs
    // is for the next one, which has another key.
    const blocks = new Map(this.blocks);
    const imports = this.imports;
    const edits = this.edits;
    /** @param {Omit<Outcome, "key">} o */
    const done = (o) => {
      this.outcome = { ...o, key: this.edits === edits ? this.key(o.goFiles, blocks, imports) : null };
      this.closures = new Map();
      return this.outcome;
    };
    const active = new Map(blocks);
    /** @type {Map<string, GoDiagnostic[]>} */
    const failed = new Map();
    for (;;) {
      const patterns = [...[...active.values()].map((b) => b.pattern), ...imports];
      if (!patterns.length) return done({ modules: [], runtime: [], goFiles: [], failed, error: null });
      const overlay = {};
      for (const b of active.values()) overlay[path.join(b.synthDir, "setup.go")] = b.go;
      const res = await emitTS({ goesm, moduleDir: this.mod.dir, overlay, patterns, parts: this.divide });
      if (!res.ok && res.diagnostics.some((d) => /expected exactly one package/.test(d.message))) {
        // goesm before v0.0.1-beta.5 lowers one package at a time.
        res.diagnostics = [{ message: "gosfc needs goesm v0.0.1-beta.5 or newer, which builds several packages as one program: go get -tool github.com/goesm-dev/goesm/cmd/goesm@latest" }];
      }
      if (res.ok) {
        if (res.parts) this.divided = { parts: res.parts, whole: new Map(res.modules.map((m) => [m.importPath, m.code])), blocks: new Map([...active].map(([p, b]) => [p, b.go])), imports, served: false };
        this.divide = false;
        const goFiles = await watchedGoFiles(res.modules, this.mod.dir);
        return done({ modules: res.modules, runtime: res.runtime, goFiles, failed, error: null });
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
      if (general || !byBlock.size) {
        // Not kept: the next lowering compiles again.
        this.outcome = { key: null, modules: [], runtime: [], goFiles: this.goFiles, failed, error: res.diagnostics };
        return this.outcome;
      }
      for (const [p, ds] of byBlock) {
        failed.set(p, ds);
        active.delete(p);
      }
    }
  }

  /**
   * The watched .go files the package importPath is lowered from, with those
   * of the packages it imports: a change to one of them changes what the
   * package does.
   * @param {string} importPath
   * @returns {string[]}
   */
  goFilesOf(importPath) {
    const o = this.outcome;
    if (!o) return [];
    const watched = new Set(o.goFiles);
    const byPath = new Map(o.modules.map((m) => [m.importPath, m]));
    const files = new Set();
    const seen = new Set();
    const visit = (p) => {
      if (seen.has(p)) return;
      seen.add(p);
      const m = byPath.get(p);
      if (!m) return;
      if (this.closures.has(p)) {
        for (const f of this.closures.get(p)) files.add(f);
        return;
      }
      for (const s of m.map.sources ?? []) if (watched.has(s)) files.add(s);
      for (const [, spec] of m.code.matchAll(/\b(?:from|import)\s*\(?\s*"(\.\.?\/[^"]+)\.ts"/g)) visit(path.posix.join(path.posix.dirname(p), spec));
    };
    visit(importPath);
    const out = [...files];
    this.closures.set(importPath, out);
    return out;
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

/**
 * The Go source files the lowered modules came from, to watch: files of the
 * user's packages, not of GOROOT or the module cache, nor goesm's own
 * replacements of standard packages (named goesm/natives/...).
 * @param {GoModuleOutput[]} modules
 * @param {string} moduleDir
 */
async function watchedGoFiles(modules, moduleDir) {
  const readOnly = await readOnlyGoDirs(moduleDir);
  const files = new Set();
  for (const m of modules) {
    for (const s of m.map.sources ?? []) {
      if (s.endsWith(".go") && path.isAbsolute(s) && !readOnly.some((d) => s.startsWith(d + path.sep))) files.add(s);
    }
  }
  return [...files];
}
