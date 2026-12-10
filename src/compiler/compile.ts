/**
 * The compiler: artifact source files → {@link CompiledArtifact}.
 *
 * No bundler. Each reachable file is transformed on its own (TypeScript/JSX
 * via the official `typescript` package, `.svelte` via `svelte/compiler`,
 * CSS/JSON/text into small modules, plain JS untouched), its imports are
 * rewritten to `sbx:` keys, and bare imports (react, svelte…) go into an
 * import map pointing at a CDN. The browser links the result.
 *
 * Plain JS and CSS artifacts compile with zero dependencies. TypeScript and
 * Svelte compilers are loaded lazily, only when such files are present: from a
 * CDN in the browser (or a worker), from `node_modules` in Node.
 *
 * Runs unchanged in browsers, workers, Node and Deno.
 *
 * @module
 */
import { PROTOCOL } from "../protocol.ts";
import type { ArtifactManifest, CompiledArtifact, CompiledLibrary } from "../protocol.ts";
import { rewriteSpecifiers, scanSpecifiers } from "./lexer.ts";

/** Source files keyed by path (`/index.tsx`, `/lib/util.ts`, `/manifest.json`…). */
export type SourceFiles = Record<string, string>;

export interface Diagnostic {
  file?: string;
  line?: number;
  column?: number;
  message: string;
  severity: "error" | "warning";
  source: "transform" | "resolve" | "manifest";
}

export interface CompileResult {
  ok: boolean;
  artifact?: CompiledArtifact;
  diagnostics: Diagnostic[];
  /** Files that took part, in load order. */
  files: string[];
}

/** The subset of the TypeScript API the compiler uses. */
export interface TsLike {
  transpileModule(src: string, o: Record<string, unknown>): {
    outputText: string;
    diagnostics?: { messageText: unknown; start?: number; file?: unknown; category: number }[];
  };
  flattenDiagnosticMessageText?(m: unknown, nl: string): string;
}

/** The subset of the Svelte compiler API the compiler uses. */
export interface SvelteLike {
  compile(src: string, o: Record<string, unknown>): { js: { code: string }; warnings?: { message: string; start?: { line: number; column: number } }[] };
  VERSION?: string;
}

/** Transform one file. Return JS module source, or null to let the next plugin try. */
export interface Plugin {
  name: string;
  test(path: string): boolean;
  transform(code: string, path: string, ctx: PluginContext): Promise<string | null> | string | null;
}

export interface PluginContext {
  options: Required<Pick<CompileOptions, "jsx" | "sourcemap">>;
  manifest: ArtifactManifest;
  typescript(): Promise<TsLike>;
  svelte(): Promise<SvelteLike>;
  warn(message: string, line?: number, column?: number): void;
  /** A problem that makes the file unusable (the build fails, the previous one keeps running). */
  error(message: string, line?: number, column?: number): void;
}

export interface CompileOptions {
  /** Entry file. Default: manifest `entry`, else the first of /index.(tsx|ts|jsx|js|svelte). */
  entry?: string;
  /** Overrides `/manifest.json`. */
  manifest?: ArtifactManifest;
  /** JSX flavour for .tsx/.jsx. Default: from manifest.jsx, else "react" when react is a dependency, else "preact" if listed, else "react". */
  jsx?: "react" | "preact";
  /** Package versions for bare imports (merged over manifest.dependencies and the defaults). */
  dependencies?: Record<string, string>;
  /** Builds the URL for a bare import. Default: esm.sh. */
  cdn?(name: string, version: string, subpath: string): string;
  /** Loads the TypeScript compiler. Default: `import("typescript")`, else from the CDN. */
  typescript?(): Promise<TsLike>;
  /** Loads the Svelte compiler. Default: `import("svelte/compiler")`, else from the CDN (same version as the svelte dependency). */
  svelte?(): Promise<SvelteLike>;
  /** Extra transforms, tried before the built-in ones. */
  plugins?: Plugin[];
  /** Inline source maps (default true). */
  sourcemap?: boolean;
  /** Bare specifiers provided by the runtime (never sent to the CDN). Default: `@panth977/sandbox/*`. */
  provided?(specifier: string): boolean;
  /** Names of host libraries (see {@link compileLibrary}): `name` and `name/…` are provided by the host, never sent to the CDN. */
  libraries?: string[];
}

export interface CompileLibraryOptions extends Omit<CompileOptions, "entry"> {
  /** The import name artifacts use, e.g. `@acme/ui`. */
  name: string;
  /** Entry of `name` itself. Default: the first of /index.(tsx|ts|jsx|js|svelte). */
  entry?: string;
  /** Subpath exports: `./x` → source file (e.g. `{ "./forms": "/forms.ts" }`), imported as `name/x`. */
  exports?: Record<string, string>;
}

export interface CompileLibraryResult {
  ok: boolean;
  library?: CompiledLibrary;
  diagnostics: Diagnostic[];
  files: string[];
}

const LIBRARY_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** Versions used when neither the manifest nor the options name one. */
export const DEFAULT_VERSIONS: Record<string, string> = {
  react: "19",
  "react-dom": "19",
  preact: "10",
  svelte: "5",
  typescript: "6",
};

export const esmSh = (name: string, version: string, subpath: string): string =>
  `https://esm.sh/${name}@${version}${subpath}`;

const NODE_BUILTINS = new Set([
  "assert", "buffer", "child_process", "cluster", "crypto", "dgram", "dns", "events", "fs", "http", "http2", "https", "net", "os",
  "path", "process", "querystring", "readline", "stream", "tls", "tty", "url", "util", "v8", "vm", "worker_threads", "zlib",
]);

const EXTS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".svelte", ".json", ".css"];
const ENTRY_CANDIDATES = ["/index.tsx", "/index.ts", "/index.jsx", "/index.js", "/main.tsx", "/main.ts", "/main.js", "/App.svelte", "/index.svelte"];

export function normalizePath(p: string): string {
  const parts: string[] = [];
  for (const seg of ("/" + p).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

function dirOf(p: string): string {
  return p.slice(0, p.lastIndexOf("/")) || "/";
}

/** `react-dom/client` → [`react-dom`, `/client`]; `@scope/pkg/x` → [`@scope/pkg`, `/x`]. */
export function splitBare(spec: string): [string, string] {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.length > n ? "/" + parts.slice(n).join("/") : ""];
}

/** Turns a file path into its module key. */
export function moduleKey(path: string): string {
  if (/\.(m?js)$/.test(path)) return "sbx:" + path;
  if (/\.(tsx?|jsx|mts)$/.test(path)) return "sbx:" + path.replace(/\.(tsx?|jsx|mts)$/, ".js");
  return "sbx:" + path + ".js"; // /App.svelte → sbx:/App.svelte.js, /a.css → sbx:/a.css.js
}

function lineCol(src: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset && i < src.length; i++) if (src[i] === "\n") (line++, (last = i));
  return { line, column: offset - last };
}

async function tryImport<T>(spec: string): Promise<T | null> {
  try {
    return (await import(/* @vite-ignore */ /* webpackIgnore: true */ spec)) as T;
  } catch {
    return null;
  }
}

const isBrowserLike = typeof (globalThis as { document?: unknown }).document !== "undefined" ||
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined";

// ---- built-in plugins ----------------------------------------------------

const cssModule = (css: string) =>
  `const css = ${JSON.stringify(css)};\nconst style = document.createElement("style");\nstyle.textContent = css;\ndocument.head.append(style);\nexport default css;\n`;

const BUILTIN: Plugin[] = [
  {
    name: "js",
    test: (p) => /\.m?js$/.test(p),
    transform: (code) => code,
  },
  {
    name: "typescript",
    test: (p) => /\.(tsx?|jsx|mts)$/.test(p),
    async transform(code, path, ctx) {
      const ts = await ctx.typescript();
      const isJsx = /\.(tsx|jsx)$/.test(path);
      const compilerOptions: Record<string, unknown> = {
        target: 99, // ESNext
        module: 99, // ESNext
        inlineSourceMap: ctx.options.sourcemap,
        inlineSources: ctx.options.sourcemap,
        verbatimModuleSyntax: false,
        isolatedModules: true,
        useDefineForClassFields: true,
        experimentalDecorators: false,
      };
      // Only JSX files get JSX settings: TypeScript rejects `jsx: undefined` with a warning.
      if (isJsx) {
        compilerOptions.jsx = 4; // react-jsx
        compilerOptions.jsxImportSource = ctx.options.jsx;
      }
      const r = ts.transpileModule(code, { fileName: path, reportDiagnostics: true, compilerOptions });
      for (const d of r.diagnostics ?? []) {
        const msg = typeof d.messageText === "string" ? d.messageText : ts.flattenDiagnosticMessageText?.(d.messageText, "\n") ?? String(d.messageText);
        const lc = d.start != null ? lineCol(code, d.start) : undefined;
        // Syntax errors (category 1) break the module: fail the build instead of shipping it.
        if (d.category === 1) ctx.error(msg, lc?.line, lc?.column);
        else ctx.warn(msg, lc?.line, lc?.column);
      }
      return r.outputText;
    },
  },
  {
    name: "svelte",
    test: (p) => p.endsWith(".svelte"),
    async transform(code, path, ctx) {
      const svelte = await ctx.svelte();
      const r = svelte.compile(code, { filename: path, generate: "client", css: "injected", dev: false });
      for (const w of r.warnings ?? []) ctx.warn(w.message, w.start?.line, w.start?.column);
      return r.js.code;
    },
  },
  { name: "css", test: (p) => p.endsWith(".css"), transform: (code) => cssModule(code) },
  {
    name: "json",
    test: (p) => p.endsWith(".json"),
    transform: (code) => `export default ${JSON.stringify(JSON.parse(code))};\n`,
  },
  {
    name: "text",
    test: (p) => /\.(txt|svg|html|md)$/.test(p),
    transform: (code) => `export default ${JSON.stringify(code)};\n`,
  },
];

// ---- compile -------------------------------------------------------------

/** Compiles source files into an artifact. Never throws; problems come back as diagnostics. */
export function compile(input: SourceFiles, options: CompileOptions = {}): Promise<CompileResult> {
  return build(input, options, null).then(({ result }) => result);
}

/**
 * Compiles the host's own code (components, helpers…) into a library every
 * artifact can import by `name` (pass it to `mount({ libraries })`, and its name
 * to the artifact's `compile({ libraries })`). Module keys live under
 * `sbx:/@lib/<name>/`, so they never collide with an artifact's. Bare imports
 * go to the CDN as usual: compile the library and its artifacts with the same
 * `dependencies` so they share one runtime (one svelte, one react).
 */
export async function compileLibrary(input: SourceFiles, options: CompileLibraryOptions): Promise<CompileLibraryResult> {
  if (!LIBRARY_NAME.test(options.name ?? "")) {
    return { ok: false, diagnostics: [{ message: `Invalid library name "${options.name}" (use a package name such as @acme/ui)`, severity: "error", source: "manifest" }], files: [] };
  }
  const exportsIn = Object.entries(options.exports ?? {});
  for (const [sub] of exportsIn) {
    if (!/^\.\/[a-z0-9._/-]+$/i.test(sub)) {
      return { ok: false, diagnostics: [{ message: `Invalid export "${sub}" (use ./name)`, severity: "error", source: "manifest" }], files: [] };
    }
  }
  const { result, keyOf } = await build(input, options, { name: options.name, extra: exportsIn.map(([, p]) => p) });
  if (!result.artifact) return { ok: false, diagnostics: result.diagnostics, files: result.files };
  const a = result.artifact;
  const library: CompiledLibrary = {
    protocol: a.protocol,
    name: options.name,
    entry: a.entry,
    exports: Object.fromEntries(exportsIn.map(([sub, p]) => [sub, keyOf(normalizePath(p))])),
    modules: a.modules,
    css: a.css,
    imports: a.imports,
  };
  return { ok: true, library, diagnostics: result.diagnostics, files: result.files };
}

async function build(
  input: SourceFiles,
  options: CompileOptions,
  lib: { name: string; extra: string[] } | null,
): Promise<{ result: CompileResult; keyOf: (path: string) => string }> {
  const keyOf = (path: string) => (lib ? moduleKey(`/@lib/${lib.name}${path}`) : moduleKey(path));
  const files: SourceFiles = {};
  for (const [p, c] of Object.entries(input)) files[normalizePath(p)] = c;
  const diagnostics: Diagnostic[] = [];
  const err = (d: Omit<Diagnostic, "severity">) => diagnostics.push({ ...d, severity: "error" });

  // manifest
  let manifest: ArtifactManifest = {};
  if (options.manifest) manifest = { ...options.manifest };
  else if (files["/manifest.json"]) {
    try {
      manifest = JSON.parse(files["/manifest.json"]);
    } catch (e) {
      err({ file: "/manifest.json", message: `Invalid JSON: ${(e as Error).message}`, source: "manifest" });
    }
  }
  const deps: Record<string, string> = {
    ...DEFAULT_VERSIONS,
    ...((manifest.dependencies as Record<string, string> | undefined) ?? {}),
    ...(options.dependencies ?? {}),
  };
  const jsx = options.jsx ?? (manifest.jsx as "react" | "preact" | undefined) ??
    ((manifest.dependencies as Record<string, string> | undefined)?.preact && !(manifest.dependencies as Record<string, string>)?.react ? "preact" : "react");
  const cdn = options.cdn ?? esmSh;
  const runtimeProvided = options.provided ?? ((s: string) => s === "@panth977/sandbox" || s.startsWith("@panth977/sandbox/"));
  const libs = options.libraries ?? [];
  const provided = (s: string) => runtimeProvided(s) || libs.some((n) => s === n || s.startsWith(n + "/"));
  const sourcemap = options.sourcemap ?? true;

  let tsPromise: Promise<TsLike> | null = null;
  let sveltePromise: Promise<SvelteLike> | null = null;
  const loadTs = () =>
    (tsPromise ??= (async () => {
      if (options.typescript) return await options.typescript();
      const local = isBrowserLike ? null : await tryImport<{ default?: TsLike } & TsLike>("typescript");
      const mod = local ?? (await tryImport<{ default?: TsLike } & TsLike>(cdn("typescript", deps.typescript, "")));
      const ts = (mod?.default ?? mod) as TsLike | null;
      if (!ts?.transpileModule) throw new Error("TypeScript compiler not available (install `typescript` or allow the CDN)");
      return ts;
    })());
  const loadSvelte = () =>
    (sveltePromise ??= (async () => {
      if (options.svelte) return await options.svelte();
      const local = isBrowserLike ? null : await tryImport<SvelteLike>("svelte/compiler");
      const mod = local ?? (await tryImport<SvelteLike>(cdn("svelte", deps.svelte, "/compiler")));
      if (!mod?.compile) throw new Error("Svelte compiler not available (install `svelte` or allow the CDN)");
      return mod;
    })());

  const plugins = [...(options.plugins ?? []), ...BUILTIN];

  // entry
  let entry = options.entry ?? (typeof manifest.entry === "string" ? manifest.entry : undefined);
  entry = entry ? normalizePath(entry) : ENTRY_CANDIDATES.find((c) => c in files);
  if (!entry || !(entry in files)) {
    err({ message: entry ? `Entry ${entry} not found` : "No entry file (add /index.tsx, /index.js, /App.svelte… or manifest.entry)", source: "resolve" });
    return { result: { ok: false, diagnostics, files: [] }, keyOf };
  }
  const extra = (lib?.extra ?? []).map(normalizePath);
  for (const p of extra) if (!(p in files)) err({ message: `Export ${p} not found`, source: "resolve" });

  const modules: Record<string, string> = {};
  const imports: Record<string, string> = {};
  const order: string[] = [];
  const seen = new Set<string>();

  const resolveRelative = (from: string, spec: string): string | null => {
    const base = normalizePath(spec.startsWith("/") ? spec : dirOf(from) + "/" + spec);
    if (base in files) return base;
    for (const e of EXTS) if (base + e in files) return base + e;
    // `./x.js` written for a `./x.ts` source (TypeScript convention)
    const m = base.match(/^(.*)\.(m?js|jsx)$/);
    if (m) for (const e of [".ts", ".tsx", ".mts"]) if (m[1] + e in files) return m[1] + e;
    for (const e of EXTS) if (`${base}/index${e}` in files) return `${base}/index${e}`;
    return null;
  };

  async function load(path: string): Promise<void> {
    if (seen.has(path)) return;
    seen.add(path);
    order.push(path);
    const src = files[path];
    let js: string | null = null;
    const warn = (message: string, line?: number, column?: number) =>
      diagnostics.push({ file: path, line, column, message, severity: "warning", source: "transform" });
    const error = (message: string, line?: number, column?: number) =>
      diagnostics.push({ file: path, line, column, message, severity: "error", source: "transform" });
    const ctx: PluginContext = { options: { jsx, sourcemap }, manifest, typescript: loadTs, svelte: loadSvelte, warn, error };
    try {
      for (const p of plugins) {
        if (!p.test(path)) continue;
        js = await p.transform(src, path, ctx);
        if (js !== null) break;
      }
    } catch (e) {
      const ex = e as { message?: string; start?: { line: number; column: number }; position?: number[] };
      err({ file: path, line: ex.start?.line, column: ex.start?.column, message: ex.message ?? String(e), source: "transform" });
      return;
    }
    if (js === null) {
      err({ file: path, message: `No transform for ${path}`, source: "transform" });
      return;
    }
    const refs = scanSpecifiers(js);
    const children: string[] = [];
    const rewritten = rewriteSpecifiers(js, refs, (r) => {
      const spec = r.value;
      if (spec.startsWith(".") || spec.startsWith("/")) {
        const target = resolveRelative(path, spec);
        if (!target) {
          err({ file: path, message: `Cannot find module "${spec}"`, source: "resolve" });
          return undefined;
        }
        children.push(target);
        return keyOf(target);
      }
      if (/^(https?:|data:|blob:)/.test(spec)) {
        if (spec.startsWith("http")) imports[spec] = spec;
        return undefined;
      }
      if (spec.startsWith("sbx:")) return undefined;
      if (provided(spec)) return undefined;
      const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
      if (spec.startsWith("node:") || NODE_BUILTINS.has(splitBare(bare)[0])) {
        err({ file: path, message: `"${spec}" is a Node.js module; artifacts run in the browser`, source: "resolve" });
        return undefined;
      }
      const [name, sub] = splitBare(spec);
      const version = deps[name] ?? "latest";
      if (!(name in deps)) {
        diagnostics.push({ file: path, message: `"${name}" is not in manifest.dependencies; using latest`, severity: "warning", source: "resolve" });
      }
      imports[spec] = cdn(name, version, sub);
      return undefined;
    });
    modules[keyOf(path)] = rewritten;
    for (const c of children) await load(c);
  }

  await load(entry);
  for (const p of extra) if (p in files) await load(p);
  const htmlBody = files["/index.html"] ? extractBody(files["/index.html"]) : undefined;
  const ok = !diagnostics.some((d) => d.severity === "error");
  const artifact: CompiledArtifact = {
    protocol: PROTOCOL,
    entry: keyOf(entry),
    modules,
    css: [],
    imports,
    ...(htmlBody !== undefined ? { html: htmlBody } : {}),
    manifest: { ...manifest, entry },
  };
  return { result: { ok, artifact: ok ? artifact : undefined, diagnostics, files: order }, keyOf };
}

/** The inside of `<body>` of an HTML file (scripts removed: the entry is the script). */
export function extractBody(html: string): string {
  const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return (m ? m[1] : html).replace(/<script[\s\S]*?<\/script>/gi, "").trim();
}
