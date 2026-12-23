// Turning a Vue SFC with <script setup lang="go"> into an SFC that the
// ordinary Vue tooling compiles.
//
//   .vue ── @vue/compiler-sfc parse ──> descriptor
//            └─ <script setup lang="go">
//                 ├─ gosfc synth  (Go side, go/scanner) ─> synthetic Go + bindings
//                 └─ goesm emit-ts (overlay)            ─> TypeScript modules + maps
//   .vue with the Go block replaced by a small <script setup> that imports the
//   lowered package and declares one const per Go binding
//            └─ @vitejs/plugin-vue compiles template, styles, HMR as usual
//
// Only the Go block is rewritten. Template, <style>, <style scoped> and any
// plain <script> stay byte-for-byte what the user wrote.
//
// .astro files take Go in two places, lowered the same way (compileAstro):
//
//   ---go frontmatter    ─> a TypeScript frontmatter that imports the lowered
//                           package, runs it once per render and declares one
//                           const per Go binding (runtime/astro.js)
//   <script lang="go">   ─> <script>import "gosfc:astro-script/<n>/<file>.js"</script>,
//                           a module that runs the lowered block in the browser
//                           (compileAstroScript)

import { babelParse, compileTemplate, parse, walkIdentifiers } from "@vue/compiler-sfc";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import MagicString from "magic-string";
import path from "node:path";
import { GosfcError, lineCol, sfcError, withFrame } from "./errors.js";
import { findGoModule, goTool, run } from "./gomod.js";
import { GoProgram } from "./program.js";

export { GosfcError } from "./errors.js";

// The bridge module the generated script imports (runtime/bridge.js). It is a
// virtual id rather than a package specifier so that Vite's SSR never
// externalizes it: it imports gosfc:convert.js, which only this plugin resolves.
export const RUNTIME_ID = "gosfc:bridge.js";
// The runtime of a Go frontmatter (runtime/astro.js).
export const ASTRO_RUNTIME_ID = "gosfc:astro.js";
// Client scripts of .astro files: gosfc:astro-script/<index>/<absolute path>.js.
// The id names the file and the script, because Astro builds the client in a
// Vite environment of its own, whose plugin instance has not seen the .astro
// file. (It does not end in .astro, which Astro's plugin would claim.)
export const ASTRO_SCRIPT_PREFIX = "gosfc:astro-script/";

/** Quick test used before parsing: does the file contain a Go setup block? */
export function mayHaveGoSetup(code) {
  return /<script\b[^>]*\blang\s*=\s*["']?go\b/.test(code);
}

// ---go at the start of an .astro file opens a Go frontmatter.
const GO_FENCE = /^\s*(---go)[ \t]*(?:\r?\n|$)/;

/** Quick test: does an .astro file have a Go frontmatter or a Go script? */
export function mayHaveGoAstro(code) {
  return GO_FENCE.test(code) || mayHaveGoSetup(code);
}

/**
 * @typedef {import("./goesm.js").GoModuleOutput} GoModuleOutput
 * @typedef {import("./goesm.js").RuntimeFile} RuntimeFile
 * @typedef {import("./program.js").GoBlock} GoBlock
 * @typedef {import("./program.js").Lowered} Lowered
 * @typedef {(block: GoBlock) => Promise<Lowered>} Lower lowers a block with the rest of its program
 * @typedef {{
 *   code: string,
 *   map: any,
 *   modules: GoModuleOutput[],
 *   runtime: RuntimeFile[],
 *   goFiles: string[],
 * }} CompileResult
 */

/**
 * Compiles one .vue file. Returns null when it has no <script setup lang="go">.
 * @param {string} code
 * @param {string} filename absolute path of the .vue file
 * @param {{ root: string, lower?: Lower }} opts lower: how the block is lowered with the
 *   rest of the app (by default, as a program of its own)
 * @returns {Promise<CompileResult | null>}
 */
export async function compileSfc(code, filename, opts) {
  const { descriptor, errors } = parse(code, { filename, sourceMap: false });
  const block = descriptor.scriptSetup;
  if (!block || block.lang !== "go") {
    if (descriptor.script?.lang === "go") {
      throw sfcError(filename, code, descriptor.script.loc.start.offset, '<script lang="go"> is not supported; use <script setup lang="go">', opts.root);
    }
    return null;
  }
  if (errors.length) return null; // let @vitejs/plugin-vue report SFC syntax errors
  if (descriptor.script?.lang === "go") {
    throw sfcError(filename, code, descriptor.script.loc.start.offset, '<script lang="go"> is not supported; use <script setup lang="go">', opts.root);
  }

  const tagOffset = code.lastIndexOf("<script", block.loc.start.offset);
  const vb = vueBlock(code, filename, descriptor, opts.root);
  const { importPath, synth, res, goFiles } = await compileGoBlock({ ...vb, lower: opts.lower });
  const hidden = hiddenByGlobals(vb.scope, synth);
  if (hidden.length) {
    const message = (name) => `${name} is also a JavaScript global, which a Vue template reads instead of a name of the block; rename it`;
    throw new GosfcError(hidden.map((b) => withFrame({ file: filename, line: b.line, column: b.column, message: message(b.name) }, code)), opts.root);
  }
  const unknown = await undeclaredReads(vb.scope, synth, descriptor);
  if (unknown.length) {
    throw new GosfcError(
      unknown.map(({ name, offset }) =>
        withFrame(
          {
            file: filename,
            ...lineCol(code, offset),
            message: `${name} is not declared: it is not a top-level name of the Go block, a prop, a variable of the template (v-for, v-slot) or a global Vue allows, so Vue would read it as undefined`,
          },
          code,
        ),
      ),
      opts.root,
    );
  }
  // Only a block whose package has async functions can block, or a
  // package that makes a vue.Computed, whose getter may be async there or
  // in a package it imports (blocking.js, loaded then: it parses goesm's
  // output with Vite's parser).
  if (/\basync\b/.test(res.modules.find((m) => m.importPath === importPath)?.code ?? "") || res.modules.some((m) => /\.NewComputed\b/.test(m.code))) {
    const { blockingCalls } = await import("./blocking.js");
    const blocked = blockingCalls({ importPath, modules: res.modules, descriptor, bindings: (synth.bindings ?? []).map((b) => b.name) });
    if (blocked.length) throw blockingError(blocked, filename, code, tagOffset, opts.root);
  }

  const s = new MagicString(code);
  // <script setup lang="go"> -> <script setup lang="ts">. Vue requires <script>
  // and <script setup> to share a language, so follow a plain <script> if any.
  const tagEnd = code.indexOf(">", tagOffset);
  const tag = code.slice(tagOffset, tagEnd);
  const langAttr = /\slang\s*=\s*(["']?)go\1/.exec(tag);
  const otherLang = descriptor.script?.lang;
  const lang = descriptor.script ? (otherLang ? ` lang="${otherLang}"` : "") : ' lang="ts"';
  s.overwrite(tagOffset + langAttr.index, tagOffset + langAttr.index + langAttr[0].length, lang);

  // The hash of the lowered Go makes the script change whenever the Go code
  // does, even if the bindings stay the same; that is what tells
  // @vitejs/plugin-vue's HMR to reload the component rather than re-render
  // it. (plugin-vue compares script ASTs, so it has to be code, not a comment.)
  // A change to another package reaches the component through Vite's HMR
  // of that package's module.
  const hash = createHash("sha256");
  for (const m of res.modules) if (m.importPath === importPath) hash.update(m.code);
  const version = JSON.stringify(hash.digest("hex").slice(0, 16));
  // A function of the block is a function of the glue, which Vue's compiler
  // sees is one: the template calls it without asking whether it is a ref.
  // A variable, which may change, is a ref.
  let funcs = 0;
  const bindings = (synth.bindings ?? [])
    .filter((b) => !vb.used || vb.used.includes(b.name))
    .map((b) => {
      const name = JSON.stringify(b.name);
      if (b.kind === "func" && !b.assigned) return `const ${b.name} = (...args) => __gosfc.call(${funcs++}, ${name}, args);`;
      if (b.kind === "const" || (b.kind === "import" && !b.assigned)) return `const ${b.name} = __gosfc.constant(${name});`;
      return `const ${b.name} = __gosfc.binding(${name});`;
    });
  const useGo = `__gosfc_useGo(__gosfc_setup, ${version}, ${vb.scope?.passesOn ?? true}, ${funcs}`;
  const glue = synth.props
    ? [
        "",
        `import { GosfcSetup as __gosfc_setup, GosfcProps as __gosfc_props } from ${JSON.stringify("go:" + importPath)};`,
        `import { useGo as __gosfc_useGo, propOptions as __gosfc_propOptions } from ${JSON.stringify(RUNTIME_ID)};`,
        // The Props fields are declared as Vue props, so that the other
        // attributes (class, style, listeners) fall through to the root
        // element: a bool field as a Boolean prop, a field with a default
        // tag with its default (the bridge reads the zero Props value).
        `const __gosfc_in = defineProps(__gosfc_propOptions(__gosfc_props${defaultsArg(synth)}));`,
        `const __gosfc = ${useGo}, __gosfc_props, __gosfc_in);`,
      ]
    : [
        "",
        `import { GosfcSetup as __gosfc_setup } from ${JSON.stringify("go:" + importPath)};`,
        `import { useGo as __gosfc_useGo } from ${JSON.stringify(RUNTIME_ID)};`,
        `const __gosfc = ${useGo});`,
      ];
  // The events the block emits, so that Vue does not take a listener of one
  // for an attribute, which falls through to the root element: @click of the
  // parent would run for the event and for the click of a root <button>. The
  // emits option of a plain <script>, which defineEmits would replace,
  // declares them itself.
  const emits = synth.emits && !(await declaresEmits(descriptor.script)) ? `defineEmits(${JSON.stringify(synth.emits)});` : "";
  if (emits) glue.push(emits);
  glue.push(...bindings);
  // Keep the line count so positions after the block do not move.
  const lines = block.content.split("\n").length;
  while (glue.length < lines) glue.push("");
  s.overwrite(block.loc.start.offset, block.loc.end.offset, glue.join("\n"));

  return {
    code: s.toString(),
    map: s.generateMap({ source: filename, includeContent: true, hires: true }),
    modules: res.modules,
    runtime: res.runtime,
    goFiles,
  };
}

/**
 * The names the template reads from the component that nothing declares:
 * not a binding of the Go block, a prop, a top-level name of a plain
 * <script>, or one of the component's own $ properties ($attrs, $slots,
 * $emit, and the app's global properties, such as $t). Vue would read them
 * as undefined. Empty when the template's reads cannot be told, or when a
 * plain <script> has an export default (its options may declare anything).
 * @param {ReturnType<typeof templateScope>} scope
 * @param {SynthOutput} synth
 * @param {import("@vue/compiler-sfc").SFCDescriptor} descriptor
 * @returns {Promise<{ name: string, offset: number }[]>}
 */
async function undeclaredReads(scope, synth, descriptor) {
  if (!scope?.reads.length) return [];
  const known = new Set((synth.bindings ?? []).map((b) => b.name));
  for (const [, name] of propFields(synth)) known.add(name);
  const script = descriptor.script;
  if (script && !script.src) {
    const { parseAst } = await import("vite");
    let ast;
    try {
      ast = parseAst(script.content, { lang: script.lang === "tsx" || script.lang === "jsx" ? script.lang : "ts" });
    } catch {
      return []; // the Vue tooling reports the plain <script>'s errors
    }
    for (const st of ast.body) {
      const d = st.type === "ExportNamedDeclaration" && st.declaration ? st.declaration : st;
      if (st.type === "ExportDefaultDeclaration") return [];
      if (d.type === "ImportDeclaration") for (const sp of d.specifiers) known.add(sp.local.name);
      if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration" || d.type === "TSEnumDeclaration") && d.id) known.add(d.id.name);
      if (d.type === "VariableDeclaration") for (const v of d.declarations) for (const n of patternNames(v.id)) known.add(n);
    }
  } else if (script?.src) {
    return [];
  }
  return scope.reads.filter((r) => !known.has(r.name) && !r.name.startsWith("$"));
}

/**
 * Whether the options a plain <script> exports may declare emits: they have
 * the option, or cannot be read here (a variable, a call, a spread, a computed
 * key). If these do not, Vue warns in development of the events emitted.
 * @param {import("@vue/compiler-sfc").SFCScriptBlock | null} script
 */
async function declaresEmits(script) {
  if (!script) return false;
  const { parseAst } = await import("vite");
  let ast;
  try {
    ast = parseAst(script.content, { lang: script.lang === "tsx" || script.lang === "jsx" ? script.lang : "ts" });
  } catch {
    return false; // the Vue tooling reports the plain <script>'s errors
  }
  const d = ast.body.find((st) => st.type === "ExportDefaultDeclaration")?.declaration;
  if (!d) return false;
  const options = d.type === "CallExpression" && d.callee.name === "defineComponent" ? d.arguments[0] : d;
  if (options?.type !== "ObjectExpression") return true;
  return options.properties.some((p) => p.type !== "Property" || p.computed || (p.key.name ?? p.key.value) === "emits");
}

/** The names a destructuring pattern (or an identifier) declares. */
function patternNames(p) {
  if (!p) return [];
  switch (p.type) {
    case "Identifier":
      return [p.name];
    case "ObjectPattern":
      return p.properties.flatMap((q) => patternNames(q.type === "RestElement" ? q.argument : q.value));
    case "ArrayPattern":
      return p.elements.flatMap((e) => patternNames(e));
    case "RestElement":
      return patternNames(p.argument);
    case "AssignmentPattern":
      return patternNames(p.left);
  }
  return [];
}

/**
 * The error of the places of a Go block that block where a Vue component
 * cannot wait (blocking.js): at the call that blocks in the setup, at the
 * template's call of a Go function that blocks, or at the call of
 * vue.NewComputed whose getter blocks, with the chain of calls that blocks.
 * @param {ReturnType<typeof import("./blocking.js").blockingCalls>} blocked
 * @param {string} filename
 * @param {string} code
 * @param {number} tagOffset
 * @param {string} root
 */
function blockingError(blocked, filename, code, tagOffset, root) {
  const rel = (f) => {
    const r = path.relative(root, f);
    return r.startsWith("..") ? f : r.split(path.sep).join("/");
  };
  const chain = (steps) =>
    steps.map((s) => `\n    ${rel(s.file)}:${s.line}: ${[s.text, s.what && (s.text ? `(${s.what})` : s.what)].filter(Boolean).join(" ")}`).join("");
  return new GosfcError(
    blocked.map((b) => {
      if (b.computed) {
        const c = b.computed;
        const here = c.file === filename;
        const message =
          `the getter of ${here ? "this vue.Computed" : `the vue.Computed made at ${rel(c.file)}:${c.line}`} blocks, and Vue computes a Computed when it is read, without waiting:${chain(b.chain)}\n` +
          `  A Computed's getter must return at once: run what blocks in a goroutine (go func() { ... }()) and keep its result in a vue.Ref.`;
        const at = here ? c : lineCol(code, tagOffset);
        return withFrame({ file: filename, line: at.line, column: at.column, message }, code);
      }
      if (b.call) {
        const message =
          `${b.call} blocks, and the template calls it while it renders, which cannot wait for it:${chain(b.chain)}\n` +
          `  A Go function the template calls must return at once: call it from an event handler, or keep its result in a vue.Ref.`;
        return withFrame({ file: filename, ...lineCol(code, b.offset), message }, code);
      }
      const message =
        `the Go block blocks while the component is set up, which Vue cannot wait for:${chain(b.chain)}\n` +
        `  Run what blocks in a goroutine (go func() { ... }()) and keep its result in a vue.Ref.`;
      const at = b.chain[0]?.file === filename ? b.chain[0] : lineCol(code, tagOffset);
      return withFrame({ file: filename, line: at.line, column: at.column, message }, code);
    }),
    root,
  );
}

/**
 * Returns the id to import the package of a block by (the plugin's virtual
 * module of the package).
 * @typedef {(importPath: string) => string} Register
 */

/**
 * Compiles the Go of one .astro file. A ---go frontmatter becomes a
 * TypeScript frontmatter that runs the lowered block once per render (awaiting
 * it if it blocks) and declares one const per Go binding; its line count stays
 * the same, so template positions do not move. Each <script lang="go"> becomes
 * a <script> importing gosfc:astro-script/<n>/<file>.js, which
 * compileAstroScript compiles when it is requested. Returns null when the file
 * has no Go.
 * @param {string} code
 * @param {string} filename absolute path of the .astro file
 * @param {{ root: string, register?: Register, lower?: Lower }} opts
 * @returns {Promise<CompileResult | null>}
 */
export async function compileAstro(code, filename, opts) {
  const s = new MagicString(code);
  const fm = goFrontmatter(code, filename, opts.root);
  /** @type {CompileResult & { blocks: string[] }} */
  const out = { code, map: null, modules: [], runtime: [], goFiles: [], blocks: [] };
  if (fm) {
    const { importPath, synth, res, goFiles } = await compileGoBlock({ ...frontmatterBlock(code, filename, fm, opts.root), lower: opts.lower });
    const jsImports = synth.jsImports ?? [];
    const bindings = synth.bindings ?? [];
    // A binding becomes a const next to the imports and Astro's own globals.
    const taken = new Map(jsImports.filter((i) => i.name !== "_").map((i) => [i.name, `the name of the import of ${JSON.stringify(i.path)}`]));
    taken.set("Astro", "Astro's global");
    const errs = bindings
      .filter((bd) => taken.has(bd.name))
      .map((bd) => {
        return withFrame({ file: filename, line: bd.line, column: bd.column, message: `${bd.name} is also ${taken.get(bd.name)}; rename one of them` }, code);
      });
    if (errs.length) throw new GosfcError(errs, opts.root);

    const id = opts.register ? opts.register(importPath) : "go:" + importPath;
    const stmts = jsImports.map((i) => (i.name === "_" ? `import ${JSON.stringify(i.path)};` : `import ${i.name} from ${JSON.stringify(i.path)};`));
    stmts.push(
      synth.props
        ? `import { GosfcSetup as __gosfc_setup, GosfcProps as __gosfc_props } from ${JSON.stringify(id)};`
        : `import { GosfcSetup as __gosfc_setup } from ${JSON.stringify(id)};`,
      `import { runGo as __gosfc_run${synth.usesAstro ? ", responseOf as __gosfc_response_of" : ""} } from ${JSON.stringify(ASTRO_RUNTIME_ID)};`,
      // The page's exports: functions of the package, and literals Astro
      // reads from the source.
      ...(synth.astroExports ?? []).map((e) =>
        e.func ? `export { ${e.func} as ${e.name} } from ${JSON.stringify(id)};` : `export const ${e.name} = ${e.value};`,
      ),
      synth.usesAstro
        ? `const __gosfc = await __gosfc_run(__gosfc_setup, ${synth.props ? "__gosfc_props" : "null"}, Astro.props, ${defaultsArg(synth).slice(2) || "undefined"}, Astro);`
        : `const __gosfc = await __gosfc_run(__gosfc_setup, ${synth.props ? "__gosfc_props" : "null"}, Astro.props${defaultsArg(synth)});`,
      // A response the Go gave with Astro.Respond is the page's answer.
      ...(synth.usesAstro ? ["const __gosfc_response = __gosfc_response_of(Astro); if (__gosfc_response) return __gosfc_response;"] : []),
      ...bindings.map((bd) => `const ${bd.name} = __gosfc(${JSON.stringify(bd.name)});`),
    );
    s.overwrite(fm.fence, fm.fence + "---go".length, "---");
    // Keep the line count: the content ends with the newline before the
    // closing ---, so it has lines - 1 lines of text to fill.
    const room = fm.content.split("\n").length - 1;
    if (room === 0) {
      s.appendLeft(fm.contentOffset, stmts.join(" ") + "\n");
    } else {
      const lines = stmts.slice(0, room - 1);
      lines.push(stmts.slice(room - 1).join(" "));
      while (lines.length < room) lines.push("");
      s.overwrite(fm.contentOffset, fm.contentOffset + fm.content.length, lines.join("\n") + "\n");
    }
    out.modules = res.modules;
    out.runtime = res.runtime;
    out.goFiles = goFiles;
  }

  const scripts = goScripts(code, fm ? fm.end : frontmatterEnd(code));
  // The file's blocks, so that the program leaves out the ones removed.
  const mod = findGoModule(path.dirname(filename));
  if (mod) {
    if (fm) out.blocks.push(blockImportPath(mod, filename, frontmatterBlock(code, filename, fm, opts.root).pkgName));
    scripts.forEach((sc, i) => out.blocks.push(blockImportPath(mod, filename, scriptBlock(code, filename, sc, i, opts.root).pkgName)));
  }
  scripts.forEach((sc, i) => {
    if (sc.otherAttrs) {
      throw sfcError(filename, code, sc.start, `<script lang="go"> takes no other attributes (found ${sc.otherAttrs})`, opts.root);
    }
    const lines = code.slice(sc.contentStart, sc.contentEnd).split("\n").length;
    s.overwrite(sc.start, sc.end, `<script>import ${JSON.stringify(astroScriptId(filename, i))};${"\n".repeat(lines - 1)}</script>`);
  });

  if (!fm && !scripts.length) return null;
  out.code = s.toString();
  out.map = s.generateMap({ source: filename, includeContent: true, hires: true });
  return out;
}

/**
 * Compiles the index-th <script lang="go"> of an .astro file into a module
 * that runs the block (bindings are not used).
 * @param {string} filename
 * @param {number} index
 * @param {{ root: string, register?: Register, lower?: Lower, code?: string }} opts
 * @returns {Promise<{ code: string, modules: GoModuleOutput[], runtime: RuntimeFile[], goFiles: string[], blocks: string[] }>}
 */
export async function compileAstroScript(filename, index, opts) {
  const code = opts.code ?? readFileSync(filename, "utf8");
  const fm = goFrontmatter(code, filename, opts.root);
  const sc = goScripts(code, fm ? fm.end : frontmatterEnd(code))[index];
  if (!sc) throw new Error(`gosfc: ${filename} has no <script lang="go"> number ${index + 1}`);
  const { importPath, res, goFiles } = await compileGoBlock({ ...scriptBlock(code, filename, sc, index, opts.root), lower: opts.lower });
  const id = opts.register ? opts.register(importPath) : "go:" + importPath;
  return {
    code: `import { GosfcSetup } from ${JSON.stringify(id)};\nGosfcSetup();\n`,
    modules: res.modules,
    runtime: res.runtime,
    goFiles,
    blocks: [importPath],
  };
}

/** The Go block of a .vue file, for compileGoBlock. */
function vueBlock(code, filename, descriptor, root) {
  const block = descriptor.scriptSetup;
  const scope = templateScope(descriptor, filename);
  return {
    code,
    filename,
    contentOffset: block.loc.start.offset,
    content: block.content,
    tagOffset: code.lastIndexOf("<script", block.loc.start.offset),
    pkgName: packageName(filename),
    root,
    used: scope?.names ?? null,
    scope,
  };
}

/**
 * Returns the names the template and the style's v-bind() may reference,
 * a superset of the bindings they read, or null when they cannot be told
 * (no template, or one in another file, in another language or with
 * errors): the free identifiers of the compiled template, the components
 * and directives it resolves by name, and the static ref="..." names.
 * @param {import("@vue/compiler-sfc").SFCDescriptor} descriptor
 * @param {string} filename
 * @returns {string[] | null}
 */
export function templateNames(descriptor, filename) {
  return templateScope(descriptor, filename)?.names ?? null;
}

/**
 * What the template reads from the component (templateNames), and where:
 * the identifiers the compiled template reads from the component's context
 * (_ctx.x), each once by its offset in the .vue file. Built-in names of
 * the template's own scope (v-for and slot variables, $event) and the
 * globals Vue allows (Math, Date, ...) are not read from the context.
 * @param {import("@vue/compiler-sfc").SFCDescriptor} descriptor
 * @param {string} filename
 * @returns {{ names: string[], reads: { name: string, offset: number }[], passesOn: boolean, code: string } | null} code: the compiled template
 */
export function templateScope(descriptor, filename) {
  const t = descriptor.template;
  if (!t || t.src || (t.lang && t.lang !== "html")) return null;
  const r = compileTemplate({ source: t.content, filename, id: "gosfc", compilerOptions: { prefixIdentifiers: true } });
  if (r.errors.length) return null;
  const names = new Set();
  // Go identifiers are Unicode letters, digits and _.
  const ident = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
  for (const m of r.code.matchAll(/_ctx\.([\p{L}_$][\p{L}\p{N}_$]*)/gu)) names.add(m[1]);
  const camel = (n) => n.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  const cap = (n) => n.charAt(0).toUpperCase() + n.slice(1);
  for (const m of r.code.matchAll(/_resolve(Component|Directive)\("([^"]+)"/g)) {
    const n = camel(m[2]);
    if (m[1] === "Directive") names.add("v" + cap(n));
    else for (const c of [n, n.split(".")[0]]) names.add(c).add(cap(c)); // <Form.Input> reads Form
  }
  const walk = (node) => {
    for (const p of node.props ?? []) if (p.type === 6 && p.name === "ref" && p.value) names.add(p.value.content);
    for (const c of node.children ?? []) walk(c);
  };
  if (t.ast) walk(t.ast);
  for (const v of descriptor.cssVars) for (const m of v.matchAll(ident)) names.add(m[0]);

  // The compiled expressions hold the context reads as simple expressions
  // _ctx.x, at the position of x in the template.
  const base = t.loc.start.offset;
  /** @type {Map<number, string>} */
  const reads = new Map();
  const seen = new Set();
  const find = (n) => {
    if (!n || typeof n !== "object" || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) {
      for (const c of n) find(c);
      return;
    }
    const m = n.type === 4 && typeof n.content === "string" && n.loc && CTX_READ.exec(n.content);
    if (m) reads.set(base + n.loc.start.offset, m[1]);
    for (const k of Object.keys(n)) if (k !== "loc" && k !== "parent" && k !== "codegenNode") find(n[k]);
    find(n.codegenNode);
  };
  find(r.ast);
  return {
    names: [...names].sort(),
    reads: [...reads].sort((a, b) => a[0] - b[0]).map(([offset, name]) => ({ name, offset })),
    passesOn: passesValues(r.ast),
    code: r.code,
  };
}

/**
 * The bindings that are named like a global Vue allows in templates (Date,
 * Number, Map, ...) and that the template reads by that name: Vue takes the
 * global.
 * @param {ReturnType<typeof templateScope>} scope
 * @param {SynthOutput} synth
 */
function hiddenByGlobals(scope, synth) {
  const named = (synth.bindings ?? []).filter((b) => TEMPLATE_GLOBALS.has(b.name) && scope?.code.includes(b.name));
  if (!named.length) return [];
  const read = new Set();
  walkIdentifiers(babelParse(scope.code, { sourceType: "module" }).program, (node, _parent, _stack, isReference, isLocal) => {
    if (isReference && !isLocal) read.add(node.name);
  });
  return named.filter((b) => read.has(b.name));
}

// The globals Vue allows in templates (isGloballyAllowed of @vue/shared).
const TEMPLATE_GLOBALS = new Set([
  "Array", "BigInt", "Boolean", "Date", "Error", "Infinity", "Intl", "JSON", "Map", "Math", "NaN", "Number", "Object",
  "RegExp", "Set", "String", "Symbol", "console", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
  "isFinite", "isNaN", "parseFloat", "parseInt", "undefined",
]);

// The directives Vue compiles into the render function.
const BUILT_IN = new Set(["bind", "cloak", "else", "else-if", "for", "html", "if", "is", "memo", "model", "on", "once", "pre", "show", "slot", "text"]);

/**
 * Whether a template gives values to a component, to the content of its own
 * <slot> or to a directive, which compare them with those of the render
 * before. The bridge then keeps what Go functions returned to it (useGo in
 * runtime/bridge.js); most components of a screen do not need that.
 * @param {any} ast the root of a compiled template
 */
function passesValues(ast) {
  const seen = new Set();
  const passes = (n) => {
    if (!n || typeof n !== "object" || seen.has(n)) return false;
    seen.add(n);
    if (n.type === 1) {
      const given = n.props.filter((p) => p.type === 7);
      if (n.tagType !== 0 && given.length > 0) return true;
      if (given.some((p) => !BUILT_IN.has(p.name))) return true;
    }
    return ["children", "branches"].some((k) => Array.isArray(n[k]) && n[k].some(passes));
  };
  return passes(ast);
}

// _ctx.x, or the handler @click="x" of an element: _ctx.x && _ctx.x(...args).
const CTX_READ = /^_ctx\.([\p{L}_$][\p{L}\p{N}_$]*)(?: && _ctx\.\1\(\.\.\.args\))?$/u;

/** The Go frontmatter of an .astro file, for compileGoBlock. */
function frontmatterBlock(code, filename, fm, root) {
  return {
    code,
    filename,
    content: fm.content,
    contentOffset: fm.contentOffset,
    tagOffset: fm.fence,
    pkgName: packageName(filename),
    root,
    block: "the Go frontmatter",
    jsImports: true,
    astro: true,
  };
}

/** The index-th <script lang="go"> of an .astro file, for compileGoBlock. */
function scriptBlock(code, filename, sc, index, root) {
  return {
    code,
    filename,
    content: code.slice(sc.contentStart, sc.contentEnd),
    contentOffset: sc.contentStart,
    tagOffset: sc.start,
    pkgName: `${packageName(filename)}_script${index}`,
    root,
    block: '<script lang="go">',
    bindings: false,
  };
}

/** The virtual id of the index-th <script lang="go"> of an .astro file. */
export function astroScriptId(filename, index) {
  return `${ASTRO_SCRIPT_PREFIX}${index}/${filename.replace(/^\//, "")}.js`;
}

/** @returns {{ file: string, index: number } | null} */
export function parseAstroScriptId(id) {
  const m = /^gosfc:astro-script\/(\d+)\/(.+)\.js$/.exec(id);
  if (!m) return null;
  return { file: /^[A-Za-z]:/.test(m[2]) ? m[2] : "/" + m[2], index: Number(m[1]) };
}

/**
 * The ---go frontmatter of an .astro file: offsets of the fence, of the Go
 * content and of the end of the closing ---.
 */
function goFrontmatter(code, filename, root) {
  const m = GO_FENCE.exec(code);
  if (!m) return null;
  const fence = m.index + m[0].indexOf("---go");
  const contentOffset = m.index + m[0].length;
  const close = /^---/gm;
  close.lastIndex = contentOffset;
  const c = close.exec(code);
  if (!c) throw sfcError(filename, code, fence, "the Go frontmatter is not closed: end it with a line ---", root);
  return { fence, contentOffset, content: code.slice(contentOffset, c.index), end: c.index + 3 };
}

/**
 * The prerender option a Go frontmatter declares with `const Prerender =
 * true` (or false), alone or in a const group, or undefined. Astro reads the
 * option from the source of a page before it is compiled (it looks for
 * `export const prerender = ...`), so @gosfc/astro reads it from the Go
 * frontmatter for Astro.
 * @param {string} code the source of an .astro file
 * @returns {boolean | undefined}
 */
export function goPrerender(code) {
  const m = GO_FENCE.exec(code);
  if (!m) return undefined;
  const close = /^---/gm;
  close.lastIndex = m.index + m[0].length;
  const c = close.exec(code);
  const fm = code.slice(m.index + m[0].length, c ? c.index : code.length);
  const p = /^[ \t]*(?:const[ \t]+)?Prerender[ \t]*=[ \t]*(true|false)[ \t]*(?:\/\/.*)?$/m.exec(fm);
  return p ? p[1] === "true" : undefined;
}

/** End of an ordinary frontmatter, or 0. */
function frontmatterEnd(code) {
  const m = /^\s*---/.exec(code);
  if (!m) return 0;
  const close = /^---/gm;
  close.lastIndex = m.index + m[0].length;
  const c = close.exec(code);
  return c ? c.index + 3 : 0;
}

/** A <script> element of an .astro file: its attributes and its content. */
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/g;

/** The <script lang="go"> elements after offset from, outside HTML comments. */
function goScripts(code, from) {
  const comments = [...code.matchAll(/<!--[\s\S]*?-->/g)].map((m) => [m.index, m.index + m[0].length]);
  const re = new RegExp(SCRIPT_RE);
  re.lastIndex = from;
  const langRE = /\slang\s*=\s*(["']?)go\1(?![\w-])/;
  const out = [];
  for (let m; (m = re.exec(code)); ) {
    if (comments.some(([a, b]) => m.index > a && m.index < b)) continue;
    if (!langRE.test(m[1])) continue;
    const contentStart = m.index + "<script".length + m[1].length + 1;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      contentStart,
      contentEnd: contentStart + m[2].length,
      otherAttrs: m[1].replace(langRE, "").trim(),
    });
  }
  return out;
}

/**
 * @typedef {{ go: string, bindings: {name: string, kind: string, line: number, column: number}[], diagnostics: {line: number, column: number, message: string}[], props: boolean, propKeys?: string[], propDefaults?: Record<string, string>, emits?: string[], jsImports: {name: string, path: string}[], usesAstro?: boolean, astroExports?: {name: string, func?: string, value?: string}[] }} SynthOutput
 */

/**
 * A Go block of a .vue or .astro file.
 * @typedef {{
 *   code: string,           // the whole file
 *   filename: string,       // its absolute path
 *   content: string,        // the Go block
 *   contentOffset: number,  // offset of content in code
 *   tagOffset: number,      // offset of the tag or fence that opens the block
 *   pkgName: string,
 *   root: string,
 *   block?: string,         // how the block is written, for messages
 *   jsImports?: boolean,    // imports of JavaScript modules are allowed
 *   astro?: boolean,        // a Go frontmatter: it may read Astro and declare the page's exports
 *   bindings?: boolean,     // false: the bindings are not used (a client script)
 *   used?: string[] | null, // the names the template may reference (null: any)
 * }} BlockInput
 */

/**
 * Where in the Go module the synthetic package of a block of filename lives:
 * a directory that exists only in the overlay, below the component, so the Go
 * visibility rules (internal/) apply as if the component were Go code in its
 * own directory. A directory no import path can name, such as the [id] of a
 * dynamic route, moves below the _gosfc of the nearest one an import path
 * can, with those characters escaped.
 */
function blockDir(mod, filename, pkgName) {
  const dirs = path.relative(mod.dir, path.dirname(filename)).split(path.sep).filter(Boolean);
  const invalid = dirs.findIndex((d) => /[^\w.~+-]/.test(d));
  const named = invalid < 0 ? dirs.length : invalid;
  const escaped = dirs.slice(named).map((d) => d.replace(/[^\w.+-]/gu, (c) => `~${c.codePointAt(0).toString(16)}~`));
  return [...dirs.slice(0, named), "_gosfc", ...escaped, pkgName].join("/");
}

/** The import path of the synthetic package of a block of filename. */
export function blockImportPath(mod, filename, pkgName) {
  return `${mod.modulePath}/${blockDir(mod, filename, pkgName)}`;
}

/**
 * Makes a Go block a Go package (gosfc synth), for goesm to compile with the
 * rest of the program.
 * @param {BlockInput} b
 * @returns {Promise<GoBlock & { synth: SynthOutput, mod: import("./gomod.js").GoModule }>}
 */
export async function synthBlock(b) {
  const { code, filename, content, contentOffset, tagOffset, pkgName } = b;
  const blockName = b.block ?? '<script setup lang="go">';
  const mod = findGoModule(path.dirname(filename));
  if (!mod) {
    throw sfcError(filename, code, contentOffset, `no go.mod found for this file; ${blockName} imports Go packages of a Go module`, b.root);
  }

  const dir = blockDir(mod, filename, pkgName);
  const importPath = blockImportPath(mod, filename, pkgName);

  const tagPos = lineCol(code, tagOffset);
  const start = lineCol(code, contentOffset);
  const gosfcBin = await goTool(mod.dir, "gosfc");

  const synthRes = await run(gosfcBin, ["synth"], {
    cwd: mod.dir,
    input: JSON.stringify({
      file: filename,
      package: pkgName,
      source: content,
      line: start.line,
      column: start.column,
      tagLine: tagPos.line,
      tagColumn: tagPos.column,
      block: blockName,
      jsImports: !!b.jsImports,
      astro: !!b.astro,
      used: b.used ?? null,
    }),
  });
  if (synthRes.code !== 0) throw new Error(`gosfc synth failed:\n${synthRes.stderr}`);
  /** @type {SynthOutput} */
  const synth = JSON.parse(synthRes.stdout);

  /** @type {import("./errors.js").SfcError[]} */
  const errs = (synth.diagnostics ?? []).map((d) => withFrame({ file: filename, line: d.line, column: d.column, message: d.message }, code));
  for (const bd of b.bindings === false ? [] : synth.bindings ?? []) {
    if (JS_RESERVED.has(bd.name)) {
      errs.push(withFrame({ file: filename, line: bd.line, column: bd.column, message: `${bd.name} is a reserved word in JavaScript and cannot be used by the template; rename it` }, code));
    }
  }
  if (errs.length) throw new GosfcError(errs, b.root);

  const relLines = [start.line, start.line + content.split("\n").length - 1];
  return {
    importPath,
    pattern: "./" + dir,
    synthDir: path.join(mod.dir, dir),
    go: synth.go,
    filename,
    code,
    lines: relLines,
    tagPos,
    root: b.root,
    synth,
    mod,
  };
}

/**
 * Lowers one Go block of a .vue or .astro file with the rest of its program
 * (b.lower), or as a program of its own.
 * @param {BlockInput & { lower?: Lower }} b
 * @returns {Promise<{ importPath: string, synth: SynthOutput, res: Lowered, goFiles: string[] }>}
 */
async function compileGoBlock(b) {
  const block = await synthBlock(b);
  const res = await (b.lower ?? ((bl) => new GoProgram(bl.mod).lowerBlock(bl)))(block);
  return { importPath: block.importPath, synth: block.synth, res, goFiles: res.goFiles };
}

// The specifiers a module imports, in static and dynamic imports and
// re-exports (from "..." and import("...")). Comments and the contents of
// other strings are skipped as whole tokens, so text that only mentions an
// import imports nothing.
const IMPORT_TOKENS =
  /<!--[\s\S]*?-->|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\b(?:from|import)\s*\(?\s*(["'])([^"'\s]+)\1|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;

/** @param {string} code */
const importSpecs = (code) => [...code.matchAll(IMPORT_TOKENS)].flatMap((m) => m[2] ?? []);

/**
 * The import paths a module imports with go: specifiers.
 * @param {string} code
 * @returns {string[]}
 */
export const goImports = (code) => (GO_IMPORT.test(code) ? importSpecs(code).flatMap((s) => (s.startsWith("go:") ? s.slice(3) : [])) : []);
const GO_IMPORT = /["']go:/; // quick test

/**
 * The import paths the TypeScript and JavaScript <script> blocks of a .vue
 * file import with go: specifiers.
 * @param {string} code
 * @param {string} filename
 * @returns {string[]}
 */
export function vueGoImports(code, filename) {
  if (!GO_IMPORT.test(code)) return [];
  const { script, scriptSetup } = parse(code, { filename, sourceMap: false }).descriptor;
  return [script, scriptSetup].flatMap((s) => (s && s.lang !== "go" ? goImports(s.content) : []));
}

const SCANNED = /\.(?:vue|astro|[cm]?[jt]sx?)$/;

/**
 * Adds to files, which has all that is to scan below root, the files outside
 * it that they import, also through others: components of another package, or
 * in node_modules.
 * @param {string[]} files
 * @param {string} root
 * @param {{ client?: boolean, serverOnly?: (file: string) => boolean, resolve: (spec: string, importer: string) => Promise<string | null> }} opts
 */
async function followImports(files, root, { client, serverOnly, resolve }) {
  const known = new Set(files);
  const asked = new Set();
  /** @param {string} file */
  const importsOf = async (file) => {
    let code;
    try {
      code = await readFile(file, "utf8");
    } catch {
      return [];
    }
    const specs = importSpecs(file.endsWith(".astro") && mayHaveGoAstro(code) ? scanAstro(code) : code);
    for (const m of code.matchAll(/^[ \t]*\/\/goesm:import[ \t]+"([^"\s]+)"/gm)) specs.push(m[1]);
    const dir = path.dirname(file);
    const found = specs.map(async (spec) => {
      if (/^(?:go|node|data|https?):/.test(spec) || asked.has(dir + "\0" + spec)) return "";
      asked.add(dir + "\0" + spec);
      if (spec.startsWith(".") && !/(?:^|[\\/])(?:\.\.|node_modules)(?:[\\/]|$)/.test(path.relative(root, path.resolve(dir, spec)))) return "";
      const id = (await resolve(spec, file).catch(() => null))?.split("?")[0];
      return id && path.isAbsolute(id) && SCANNED.test(id) ? path.normalize(id) : "";
    });
    return Promise.all(found);
  };
  for (let next = files.filter((f) => !client || !serverOnly?.(f)); next.length; ) {
    const found = new Set((await Promise.all(next.map(importsOf))).flat());
    next = [...found].filter((f) => f && !known.has(f) && !(client && serverOnly?.(f)));
    for (const f of next) known.add(f);
    files.push(...next);
  }
}

const GO_KEYWORDS = new Set(["break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch", "type", "var"]);

/**
 * What Vite's dependency scanner is shown of an .astro file with Go: the
 * JavaScript imports of its Go frontmatter and the imports of its other
 * <script> elements (the scanner would read a Go script as TypeScript).
 */
export function scanAstro(code) {
  const specs = new Set();
  const fm = /^\s*---go[ \t]*\r?\n([\s\S]*?)^---/m.exec(code);
  if (fm) {
    for (const m of fm[1].matchAll(/(?:^|[\s(;])([A-Za-z_]\w*)\s+"([^"\\]+)"/g)) {
      const p = m[2];
      if (!GO_KEYWORDS.has(m[1]) && (/^(?:\.{0,2}\/|@)/.test(p) || p.includes(":"))) specs.add(p);
    }
  }
  for (const m of code.matchAll(SCRIPT_RE)) {
    if (/\slang\s*=\s*(["']?)go\1(?![\w-])/.test(m[1])) continue;
    const src = /\ssrc\s*=\s*["']([^"']+)["']/.exec(m[1]);
    if (src) specs.add(src[1]);
    for (const i of m[2].matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"']+)\1/g)) specs.add(i[2]);
  }
  return [...specs].map((p) => `import ${JSON.stringify(p)};\n`).join("") + "export default {};\n";
}

/**
 * The Go blocks of the .vue and .astro files under root that belong to the
 * Go module mod, made Go packages, and the packages JavaScript modules there
 * import with go: (with the file importing each). A file that fails is skipped: it reports its error when
 * it is compiled. Directories Vite does not serve from are skipped: hidden
 * ones, node_modules, build output (outDirs, and caches marked with
 * CACHEDIR.TAG, such as Cargo's target).
 *
 * With opts.env "client", only the Go that can run in the browser: not the
 * frontmatter of .astro files (a Go one, or the go: imports of a TypeScript
 * one), nor the go: imports of the files opts.serverOnly names. With "server",
 * not that of the <script> elements of .astro files. With opts.resolve, also
 * the Go of the files outside root that the app imports. opts.entries are
 * files of the app that are in the directories skipped.
 * @param {string} root
 * @param {import("./gomod.js").GoModule} mod
 * @param {string[]} outDirs
 * @param {{ env?: "client" | "server", serverOnly?: (file: string) => boolean, resolve?: (spec: string, importer: string) => Promise<string | null>, entries?: string[] }} [opts]
 * @returns {Promise<{ blocks: GoBlock[], imports: [string, string][] }>}
 */
export async function scanGoModule(root, mod, outDirs, opts = {}) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === "CACHEDIR.TAG")) return;
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && e.name !== "node_modules" && !outDirs.includes(p)) walk(p);
      } else if (SCANNED.test(e.name)) {
        files.push(p);
      }
    }
  };
  walk(root);
  const client = opts.env === "client";
  const server = opts.env === "server";
  files.push(...(opts.entries ?? []).filter((f) => !files.includes(f)));
  if (opts.resolve) await followImports(files, root, { client, serverOnly: opts.serverOnly, resolve: opts.resolve });

  const inputs = [];
  /** @type {[string, string][]} */
  const imports = [];
  for (const file of files) {
    if (findGoModule(path.dirname(file))?.dir !== mod.dir) continue;
    let code;
    try {
      code = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      if (file.endsWith(".vue")) {
        for (const i of vueGoImports(code, file)) imports.push([i, file]);
        if (!mayHaveGoSetup(code)) continue;
        const { descriptor, errors } = parse(code, { filename: file, sourceMap: false });
        if (!errors.length && descriptor.scriptSetup?.lang === "go") inputs.push(vueBlock(code, file, descriptor, root));
        continue;
      }
      if (file.endsWith(".astro") && mayHaveGoAstro(code)) {
        const fm = goFrontmatter(code, file, root);
        if (fm && !client) inputs.push(frontmatterBlock(code, file, fm, root));
        if (!server) goScripts(code, fm ? fm.end : frontmatterEnd(code)).forEach((sc, i) => inputs.push(scriptBlock(code, file, sc, i, root)));
      }
    } catch {
      continue;
    }
    if (client && opts.serverOnly?.(file)) continue;
    let js = code;
    if (file.endsWith(".astro") && opts.env) {
      const end = frontmatterEnd(code);
      js = client ? code.slice(end) : code.slice(0, end) + code.slice(end).replace(SCRIPT_RE, "");
    }
    for (const i of goImports(js)) imports.push([i, file]);
  }

  const blocks = [];
  let next = 0;
  const worker = async () => {
    while (next < inputs.length) {
      const b = inputs[next++];
      try {
        blocks.push(await synthBlock(b));
      } catch {
        // reported when the file is compiled
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { blocks, imports };
}

/**
 * An SFC whose Go block failed to compile, as shown to @vitejs/plugin-vue's
 * HMR: the Go block becomes an empty script whose content still changes with
 * the Go source, so the component is requested again and the compile error is
 * reported from the transform with its .vue position.
 * @param {string} code
 * @param {string} filename
 */
export function placeholderSfc(code, filename) {
  const block = parse(code, { filename, sourceMap: false }).descriptor.scriptSetup;
  if (!block || block.lang !== "go") return code;
  const tagOffset = code.lastIndexOf("<script", block.loc.start.offset);
  const tag = code.slice(tagOffset, block.loc.start.offset).replace(/\slang\s*=\s*(["']?)go\1/, ' lang="ts"');
  const comment = "\n/* gosfc: Go compile error: " + JSON.stringify(block.content).replace(/\*\//g, "* /") + " */\n";
  return code.slice(0, tagOffset) + tag + comment + code.slice(block.loc.end.offset);
}

/** Summary.vue -> summary_vue */
export function packageName(filename) {
  let n = path.basename(filename).toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!/^[a-z_]/.test(n)) n = "_" + n;
  return n;
}

// defaultsArg is the argument passing the `default:"..."` tags of the Props
// fields to the runtime, or nothing when there are none.
function defaultsArg(synth) {
  return synth.propDefaults && Object.keys(synth.propDefaults).length ? `, ${JSON.stringify(synth.propDefaults)}` : "";
}

/**
 * The key of the props object (the js tag, the json tag name or the field
 * name) and the prop name of each field of Props: the key with its leading
 * capitals lowered and camelized as Vue normalizes a declared name
 * ("display-name" is displayName), as propOptions (runtime/bridge.js)
 * declares them; without the names Vue keeps for itself. Vue matches the
 * kebab-case attributes to them too.
 * @param {{ propKeys?: string[] }} synth
 * @returns {[string, string][]}
 */
export function propFields(synth) {
  return (synth.propKeys ?? [])
    .map((k) => [k, k.replace(/^[A-Z]+(?=[A-Z][a-z]|$)|^[A-Z]/, (s) => s.toLowerCase()).replace(/-(\w)/g, (_, c) => c.toUpperCase())])
    .filter(([, n]) => n !== "key" && n !== "ref");
}

// Identifiers that are valid in Go but cannot name a JavaScript binding.
export const JS_RESERVED = new Set([
  "arguments", "await", "class", "catch", "debugger", "delete", "do", "enum", "eval", "export",
  "extends", "finally", "implements", "in", "instanceof", "interface", "let", "new", "null",
  "package", "private", "protected", "public", "static", "super", "this", "throw", "true", "false",
  "try", "typeof", "void", "while", "with", "yield", "undefined",
]);
