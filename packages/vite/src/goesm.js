// The boundary between gosfc and goesm.
//
// This is the only file that knows how goesm is invoked and how its output is
// laid out. gosfc hands goesm generated Go files through the go command's
// standard overlay mechanism and gets TypeScript modules with source maps, or
// diagnostics, back:
//
//   goesm emit-ts -overlay <overlay.json> -o <dir> <package pattern>...
//     -> <dir>/<import path>.ts (+ .ts.map)     one module per Go package
//     -> <dir>/@goesm/runtime/*.ts               the goesm runtime
//     -> <dir>/<import path>.d.ts                the exports of an entry (-dts, goesm
//                                                 after v0.0.1-beta.7): the types of go: imports
//     -> <dir>/<import path>.blocking.json       the functions of an entry that block, with
//                                                 the chain of calls down to what waits (-blocking,
//                                                 goesm after v0.0.1-beta.9)
//     -> <parts dir>/<import path>.ts, $1.ts ... the same modules divided between the entries that
//                                                 use them (-parts, goesm after v0.0.1-beta.9)
//     modules import each other and the runtime with relative "./x.ts" specifiers
//     -> exit 1 and "<file>:<line>:<col>: <message> [<layer>]" on stderr
//
// Parsing, type checking, module and package resolution and lowering all
// happen inside goesm (and the go command it drives). gosfc never looks at a
// Go AST.

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "./gomod.js";

/**
 * @typedef {{ file: string, line: number, column: number, what: string }} BlockingStep
 * @typedef {{ name: string, file: string, line: number, column: number, steps: BlockingStep[] }} BlockingFunc
 * @typedef {{ importPath: string, code: string, map: any, dts?: string, blocking?: BlockingFunc[], pure?: boolean }} GoModuleOutput
 * @typedef {{ file: string, code: string }} RuntimeFile
 * @typedef {{ file?: string, line?: number, column?: number, message: string, layer?: string }} GoDiagnostic
 * @typedef {{ ok: true, modules: GoModuleOutput[], parts?: GoModuleOutput[], runtime: RuntimeFile[] }
 *   | { ok: false, diagnostics: GoDiagnostic[] }} GoesmResult
 */

/**
 * Lowers the Go packages `patterns` (and their dependencies) to TypeScript,
 * as one program whose entries they are.
 * @param {object} opts
 * @param {string} opts.goesm path of the goesm binary
 * @param {string} opts.moduleDir directory of the main module's go.mod
 * @param {Record<string, string>} opts.overlay absolute path -> file contents
 * @param {string[]} opts.patterns Go package patterns, relative to moduleDir
 * @param {boolean} [opts.parts] also return the modules divided between the entries: the parts of
 *   package p are named p, p$1, p$2 ..., and together export what the module of p does; those
 *   that run nothing when the package is initialized are pure
 * @returns {Promise<GoesmResult>}
 */
export async function emitTS(opts) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gosfc-"));
  try {
    const replace = {};
    let i = 0;
    for (const [target, content] of Object.entries(opts.overlay)) {
      const file = path.join(tmp, `overlay${i++}.go`);
      await writeFile(file, content);
      replace[target] = file;
    }
    const overlayFile = path.join(tmp, "overlay.json");
    await writeFile(overlayFile, JSON.stringify({ Replace: replace }));
    const outDir = path.join(tmp, "out");
    const partsDir = path.join(tmp, "parts");
    // goesm v0.0.1-beta.9 and older do not divide modules or explain what
    // blocks, and v0.0.1-beta.7 and older write no declaration files: a flag
    // goesm does not know is left out.
    let flags = [["-dts"], ["-blocking"], ...(opts.parts ? [["-parts", partsDir]] : [])];
    let r;
    for (;;) {
      r = await run(opts.goesm, ["emit-ts", ...flags.flat(), "-overlay", overlayFile, "-o", outDir, ...opts.patterns], { cwd: opts.moduleDir });
      const unknown = r.code !== 0 && /flag provided but not defined: (-\w+)/.exec(r.stderr)?.[1];
      if (!flags.some(([f]) => f === unknown)) break;
      flags = flags.filter(([f]) => f !== unknown);
    }
    if (r.code !== 0) {
      return { ok: false, diagnostics: parseDiagnostics(r.stderr) };
    }

    const files = r.stdout.split("\n").map((l) => l.trim());
    /** The modules goesm wrote to dir. @param {string} dir @returns {Promise<GoModuleOutput[]>} */
    const read = (dir) =>
      Promise.all(
        files
          .filter((f) => f.startsWith(dir + path.sep) && f.endsWith(".ts"))
          .map(async (tsFile) => {
            const importPath = path.relative(dir, tsFile).split(path.sep).join("/").replace(/\.ts$/, "");
            const code = absoluteFileImports(stripSourceMapComment(await readFile(tsFile, "utf8")), tsFile, dir);
            const map = absoluteSources(JSON.parse(await readFile(tsFile + ".map", "utf8")), tsFile);
            const dts = await readFile(tsFile.replace(/\.ts$/, ".d.ts"), "utf8").catch(() => undefined);
            const why = await readFile(tsFile.replace(/\.ts$/, ".blocking.json"), "utf8").catch(() => undefined);
            return { importPath, code, map, dts, blocking: why === undefined ? undefined : JSON.parse(why) };
          }),
      );
    const modules = await read(outDir);
    let parts;
    if (flags.some(([f]) => f === "-parts")) {
      parts = await read(partsDir);
      // Modules import what is initialized before them by its path alone.
      const initialized = new Set(parts.flatMap((m) => [...m.code.matchAll(/^import "(\.\.?\/[^"\n]+)\.ts";$/gm)].map(([, spec]) => path.posix.join(path.posix.dirname(m.importPath), spec))));
      for (const m of parts) m.pure = m.importPath.includes("$") && !initialized.has(m.importPath);
    }
    const runtimeDir = path.join(outDir, "@goesm", "runtime");
    /** @type {RuntimeFile[]} */
    const runtime = [];
    for (const file of await readdir(runtimeDir)) {
      if (file.endsWith(".ts")) runtime.push({ file, code: await readFile(path.join(runtimeDir, file), "utf8") });
    }
    return { ok: true, modules, parts, runtime };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * goesm writes one diagnostic per line: "<pos>: <message> [<layer>]", where
 * <pos> is file:line:col as reported by the Go frontend, or no position.
 * @param {string} stderr
 * @returns {GoDiagnostic[]}
 */
export function parseDiagnostics(stderr) {
  /** @type {GoDiagnostic[]} */
  const out = [];
  for (const raw of stderr.split("\n")) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (/^\s/.test(line) && out.length) {
      out[out.length - 1].message += "\n" + line;
      continue;
    }
    let message = line;
    let layer;
    const lm = / \[([^\]]+)\]$/.exec(message);
    if (lm) {
      layer = lm[1];
      message = message.slice(0, lm.index);
    }
    const pm = /^(.+?):(\d+):(\d+): (.*)$/s.exec(message);
    if (pm) {
      out.push({ file: pm[1], line: Number(pm[2]), column: Number(pm[3]), message: pm[4], layer });
    } else {
      out.push({ message, layer });
    }
  }
  return out;
}

/**
 * goesm writes the files that //goesm:import directives import (a .ts
 * function, a .vue component) relative to the module's place in the output
 * directory. The modules live in Vite's module graph under virtual ids, so
 * those imports become absolute paths of the files, the dynamic import()
 * of a lazy directive and an import for its effects too.
 * @param {string} code
 * @param {string} tsFile
 * @param {string} outDir
 */
export function absoluteFileImports(code, tsFile, outDir) {
  /** @param {string} spec */
  const absolute = (spec) => {
    const target = path.resolve(path.dirname(tsFile), spec);
    return target.startsWith(outDir + path.sep) ? undefined : JSON.stringify(target.split(path.sep).join("/"));
  };
  return code
    .replace(/^(import (?:[^"\n]*from )?)"(\.\.?\/[^"\n]*)";$/gm, (line, head, spec) => {
      const abs = absolute(spec);
      return abs ? `${head}${abs};` : line;
    })
    .replace(
      // The loader of a lazy //goesm:import: const f = (): Promise<any> => (f$m ??= import("./x.ts"));
      /^(const ([\w$]+) = \(\): Promise<any> => \(\2\$m \?\?= import\()"(\.\.?\/[^"\n]*)"(\)\);)$/gm,
      (line, head, _name, spec, tail) => {
        const abs = absolute(spec);
        return abs ? `${head}${abs}${tail}` : line;
      },
    );
}

/** @param {string} code */
/**
 * goesm after v0.0.1-beta.9 names the sources of its maps relative to the
 * module's file, so that a moved tree keeps working. gosfc's output lives
 * in a temporary directory, and the sources name the Go files it watches
 * and shows in errors: they are made absolute again.
 * @param {any} map
 * @param {string} tsFile
 */
function absoluteSources(map, tsFile) {
  const dir = path.dirname(tsFile);
  if (Array.isArray(map.sources)) map.sources = map.sources.map((s) => (typeof s === "string" && !path.isAbsolute(s) && !s.startsWith("goesm/") ? path.resolve(dir, s) : s));
  return map;
}

function stripSourceMapComment(code) {
  return code.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, "\n");
}
