# Sandbox Environment

Run untrusted mini-apps ("artifacts") inside any web app — sandboxed, two-way
connected to the host through a typed API — and give people the tools to write
and compile them in the browser. For backend code in any language, see the
[backend sandbox](server/README.md): the same model, with hard CPU, memory and network limits. **Zero runtime dependencies.** Web standards only;
the dev tools load TypeScript, the Svelte compiler and the Monaco editor from a CDN when used.

```
@panth977/sandbox
├─ /host       mount(div, { artifact, api, middleware, theme })   — the render engine
├─ /element    <sbx-artifact [artifact] [api]>                     — the same, as a custom element (Angular, plain JS, …)
├─ /svelte     use:artifact / {@attach sandbox(…)}                 — Svelte adapter
├─ /artifact   host · env · expose · onTheme                       — what artifacts import
├─ /ui         CSS kit + <sbx-select> <sbx-table> <sbx-chart> …    — the component library
├─ /compiler   compile(files) → artifact (browser, worker, Node)  — no bundler, no WASM
├─ /dev        mountDev(div, { files, api, hostTypes })           — IDE (Monaco) + live preview
├─ /editor     <sbx-editor>                                        — a tiny zero-dep code field
├─ /bridge     createEndpoint(port)                                — the typed RPC on its own
└─ /middleware scopes · confirm · rateLimit · audit · dryRun
```

## Why

Teams keep asking an admin/ops team for small tools: a bulk edit, a one-off
report, a dashboard. This lets anyone (or their AI agent) build them as
**artifacts** that run inside your existing app, reuse your APIs with the
viewer's permissions, look native, and never touch your tokens.

- **Isolation by the browser.** Each artifact runs in an `<iframe sandbox="allow-scripts">`
  with an opaque origin: no access to your DOM, cookies, `localStorage` or tokens.
  A strict CSP closes the network unless the artifact's manifest asks and the host allows.
- **Your frontend is its backend.** The artifact calls `await host.devices.list()`;
  your host implements it (with your auth). Streams (`for await`), callbacks,
  cancellation and errors all cross the bridge.
- **Permissions as middleware.** Scopes, confirm-before-destructive, rate limits and an
  audit trail are a line each.
- **Any framework, both sides.** Hosts: vanilla, Svelte (Angular/React are ~50 lines on
  `mount`). Artifacts: plain JS, React/Preact (TSX) or Svelte 5 — compiled to plain ES modules.
- **Browser-first compiler.** No server compute per edit: TypeScript/JSX and Svelte are
  compiled in the browser (or a worker), modules are linked by the browser through an
  import map. The same compiler runs in Node for CI.

## Works with

| | plain JS | React | Svelte | Angular |
|---|---|---|---|---|
| **Artifact** (inside the sandbox) | ✓ `.js` / `.ts` | ✓ `.jsx` / `.tsx` (Preact too) | ✓ Svelte 5 `.svelte` | — |
| **Host** (your app) | ✓ `mount()` or `<sbx-artifact>` | `<sbx-artifact>` (not tested in a React app yet) | ✓ `use:artifact`, `{@attach sandbox()}`, `<sbx-artifact>` | ✓ `<sbx-artifact>` (tested with Angular 15) |

CI builds and drives real host apps in Chromium, Firefox and WebKit — [`examples/angular15`](examples/angular15)
(Angular 15.2, TypeScript 4.8, `moduleResolution: "node"`), [`examples/svelte5`](examples/svelte5) (Vite) and a
plain page — each running the same artifact written in plain JS, React and Svelte, with calls both ways.

## Install

```sh
deno add jsr:@panth977/sandbox          # Deno
npx jsr add @panth977/sandbox           # npm, pnpm (pnpm dlx jsr add …), yarn, bun
```

Or straight from a CDN, no install (plain ES modules):

```ts
import { mount } from "https://esm.sh/jsr/@panth977/sandbox@0.2/host";
// or the prebuilt files of a GitHub release:
import { mount } from "https://cdn.jsdelivr.net/gh/Panth977/sandbox-environment@v0.2.3/dist/host/mod.js";
```

Published on [JSR](https://jsr.io/@panth977/sandbox) from CI on every `v*` tag.

## Quick start

### 1. Host: mount an artifact

```ts
import { mount, scopes, confirm, audit } from "jsr:@panth977/sandbox/host";

const handle = mount(document.getElementById("slot")!, {
  artifact,                                  // from the compiler (JSON)
  env: { orgId: "o7" },
  theme: { mode: "dark" },
  api: {
    devices: {
      list: (q) => http.get("/devices", { params: q }),                // uses YOUR token
      bulkAllocate: (ids, org) => http.post("/devices/allocate", { ids, org }),
    },
    live: { async *readings(id) { for await (const r of socket.stream(id)) yield r; } },
  },
  middleware: [
    audit((e) => log.push(e)),
    scopes({ "devices.list": "devices:read", "devices.*": "devices:write", "live.*": "devices:read" }, granted),
    confirm({ "devices.bulkAllocate": ([ids]) => `Move ${ids.length} devices?` }, (q) => myConfirmDialog(q)),
  ],
  network: ["https://api.open-meteo.com"],   // what artifacts may fetch (∩ their manifest)
  onConsole: (e) => console.log("[artifact]", ...e.args),
  onError: (e) => console.warn("[artifact]", e.message),
});
await handle.ready;
await handle.remote.getSelection();          // call what the artifact exposed
handle.setTheme({ mode: "light" });
handle.destroy();
```

Svelte:

```svelte
<script>
  import { artifact } from "@panth977/sandbox/svelte";
</script>
<div use:artifact={{ artifact: compiled, api, theme }}></div>
```

#### Angular (15 and later)

```ts
import { CUSTOM_ELEMENTS_SCHEMA, Component } from "@angular/core";
import "@panth977/sandbox/element"; // defines <sbx-artifact>
import type { CompiledArtifact } from "@panth977/sandbox/host";

@Component({
  selector: "app-tool",
  standalone: true,                   // or add the schema to your NgModule
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `<sbx-artifact [artifact]="compiled" [api]="api" [theme]="theme"
               (sbx-ready)="ready = true" (sbx-error)="onError($event)"></sbx-artifact>`,
})
export class ToolComponent {
  compiled?: CompiledArtifact;
  api = { devices: { list: () => this.http.get("/devices").toPromise() } };
  // …
}
```

Types resolve with the classic `moduleResolution: "node"` too (the package maps its subpaths with
`typesVersions`) and check under TypeScript 4.8. A host API that updates the view from a call can wrap
its work in `NgZone.run`.

#### Plain JS

```html
<script type="module">
  import "https://cdn.jsdelivr.net/gh/Panth977/sandbox-environment@v0.2.3/dist/host/element.js";
  const el = document.querySelector("sbx-artifact");
  el.artifact = compiled;
  el.api = { hello: async (name) => `hi ${name}` };
</script>
<sbx-artifact size="auto"></sbx-artifact>
```

Reactive state can be passed as is — Svelte `$state`, Vue `reactive` and other proxies are copied
to plain data before they cross into the sandbox.

### 2. Artifact: use the host

```tsx
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { host, env } from "@panth977/sandbox/artifact";
import { toast } from "@panth977/sandbox/ui";

function App() {
  const [rows, setRows] = useState([]);
  useEffect(() => { host.devices.list({ orgId: env.orgId }).then(setRows); }, []);
  return (
    <main className="sbx-page sbx-stack">
      <sbx-table rows={rows} selectable />
      <sbx-chart type="bar" data={rows} x="name" y="pm25" />
      <button className="sbx-btn sbx-btn--primary" onClick={async () => {
        await host.devices.bulkAllocate(rows.map((r) => r.id), "spare");
        toast("Moved", "success");
      }}>Move to spare pool</button>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
```

Types for `host` come from the host: ship a `.d.ts` that augments `HostApi`:

```ts
declare module "@panth977/sandbox/artifact" {
  interface HostApi {
    devices: { list(q?: { orgId?: string }): Promise<Device[]>; bulkAllocate(ids: string[], org: string): Promise<{ ok: number }> };
    live: { readings(id: string): AsyncIterable<Reading> };
  }
}
```

### 3. Compile (browser, worker or Node)

```ts
import { compile } from "@panth977/sandbox/compiler";
const { ok, artifact, diagnostics } = await compile({
  "/manifest.json": `{ "name": "Allocator", "dependencies": { "react": "19", "react-dom": "19" }, "scopes": ["devices:read"] }`,
  "/index.tsx": "…",
  "/App.tsx": "…",
});
```

CLI: `deno run -A jsr:@panth977/sandbox/cli build ./my-artifact -o artifact.json`.

### 4. Develop: editor + live preview

```ts
import { mountDev } from "@panth977/sandbox/dev";
mountDev(document.getElementById("ide")!, { files, api, hostTypes, onSave: (files) => save(files) });
```

Left: a file explorer (folders; create, rename, drag to move, delete) and tabs. The editor is
[Monaco](https://microsoft.github.io/monaco-editor/) — the editor of VS Code — loaded on first use
from jsDelivr (`monacoBase` to serve it yourself; the kit pins the version it is tested with), so
find/replace, multi-cursor, the command palette (F1), folding and VS Code's keyboard shortcuts all work.

The language features come from the kit's TypeScript worker: errors, completions, hover, signature
help, go to definition (F12, across files), find references, rename (F2, across files) and format —
from your `hostTypes`, the UI kit and npm types fetched on demand, in `.ts/.tsx/.js` files and in
`.svelte` files (script blocks and template expressions, runes and `$store` reads typed).
Completions say what each item is — object (of methods), method, property — with its short type,
and the pane beside the list shows the full signature, an object's members and the docs. Right: the same
sandbox viewers get. Bottom: problems and console.

## The UI kit

Importing `@panth977/sandbox/ui` (the runtime does it for artifacts) installs:

- **Tokens** — `--sbx-bg, --sbx-surface, --sbx-text, --sbx-accent, --sbx-danger, …`, light/dark/system,
  chart palette `--sbx-c1…c8`. Set them from the host with `theme.vars`.
- **Typography & base** — headings, links, code, lists, focus rings (zero-specificity, your CSS wins).
- **Classes for native elements** — `sbx-btn` (+ `--primary|--ghost|--danger|--link|--sm|--lg|--icon`),
  `sbx-input`, `sbx-textarea`, `sbx-native-select`, `sbx-check`, `sbx-field/label/hint/error`,
  `sbx-input-group`, `sbx-card`, `sbx-badge`, `sbx-tag`, `sbx-alert`, `sbx-progress`, `sbx-skeleton`,
  `sbx-empty`, `sbx-table`, `sbx-kv`, `sbx-stat`, `sbx-avatar`, `sbx-kbd`, `sbx-list`, layout
  (`sbx-page`, `sbx-stack`, `sbx-row`, `sbx-grid`, `sbx-toolbar`).
- **Custom elements** — `<sbx-select>` (single/multi, searchable, groups, form-associated),
  `<sbx-menu>`, `<sbx-dialog>` + `confirmDialog()` / `promptDialog()`, `<sbx-tabs>`, `<sbx-switch>`,
  `<sbx-tooltip>`, `<sbx-table>` (sort, select, loading/empty), `<sbx-chart>` (line, area, bar,
  stacked, pie, donut), `toast()`.

**Lazy by default.** The definitions (tag, properties, attributes, methods, form association)
are registered synchronously and are tiny; each component's code is its own module, loaded the
first time that tag is rendered. Properties set and methods called before that are kept and
replayed, so `table.rows = data` or React's `rows={data}` work from the first render
(`lazyStats.loaded` lists what has loaded).

Hosts can provide their *own* components too, also lazily:

```ts
mount(el, {
  artifact, api,
  components: [
    // a plain pack: imported the first time <oz-map> appears
    { url: "https://cdn.example.com/oz-map.js", tags: ["oz-map"] },
    // a kit-style pack: definitions now, code on first render
    // (the module exports `elements: { "oz-line-chart": Impl }`, written like ui/lazy.ts describes)
    { url: "https://cdn.example.com/oz-charts.js", elements: { "oz-line-chart": { props: ["series"], attrs: ["height"] } } },
  ],
});
```

## Host libraries

Custom elements suit any framework. When host and artifacts share one (say Svelte), the host
can hand them its components as a **library** instead: real components, imported by name, with
props, callbacks and context working as in any app. The host compiles the library once, the
sandbox delivers it into every artifact and maps its name in the import map.

```ts
import { compile, compileLibrary } from "@panth977/sandbox/compiler";

// host: its own components (sandbox-safe code: no host globals, talk to the host through `host`)
const { library } = await compileLibrary(
  { "/index.ts": `export { default as OrgPicker } from "./OrgPicker.svelte";`, "/OrgPicker.svelte": "…", "/forms.ts": "…" },
  { name: "@acme/ui", exports: { "./forms": "/forms.ts" }, dependencies: { svelte: "5" } },
);

// artifacts: compiled with the library's name, so it never goes to the CDN
const { artifact } = await compile(files, { libraries: ["@acme/ui"], dependencies: { svelte: "5" } });
mount(el, { artifact, api, libraries: [library!] });
```

```svelte
<script>
  import { OrgPicker } from "@acme/ui";          // the library itself
  import { fieldCount } from "@acme/ui/forms";   // a subpath export
</script>
<OrgPicker value={org} onchange={(v) => (org = v)} />
```

- Library modules live under `sbx:/@lib/<name>/`, so they never collide with an artifact's.
- Bare imports are shared: compile library and artifacts with the same `dependencies` so both get
  one svelte (or react) runtime. When they differ, the artifact's URL wins and `mount` warns
  through `onConsole`.
- The library's global CSS (CSS files it imports) is added before the artifact runs.
- The dev engine takes `libraries` like `mount` and adds their names to its compile; give their
  types with `ambientTypes` (`declare module "@acme/ui" { … }`).
- A library is code running *inside* the sandbox with the artifact's permissions, nothing more.

## Security model

- `sandbox="allow-scripts"` — never `allow-same-origin` (the library refuses it).
- Opaque origin; the host accepts messages only from the iframe's own window, then
  only on a private `MessagePort`.
- CSP per artifact: `default-src 'none'`, scripts only from a per-mount nonce, `blob:`
  and the import map's CDN origins; `connect/img/font/media-src` only for the manifest's
  `network` ∩ the host's allowlist.
- The API is an allowlist of plain-object functions; `_private`, `__proto__`, `constructor`
  are unreachable. Errors cross without stacks.
- Calls run as the **viewer** (the host's session): sharing an artifact never escalates.

Two iframe modes: `srcdoc` (default, no extra infrastructure; note it also inherits the
host page's CSP) and `{ url }` for a dedicated sandbox origin (`sbx runtime-html` writes
the file and its CSP header) — recommended in production.

## Zero dependencies

The published package has no dependencies. Two optional *peer tools* are loaded only
when needed: the official `typescript` package (TS/JSX transpile and type checking) and
`svelte/compiler` (for `.svelte` files) — from `node_modules` in Node, from a CDN in the
browser. Artifact frameworks (React, Preact, Svelte runtime) are the artifact's own choice,
served via the import map. Repo tooling: `tsc`-free (Deno checks, Node's built-in type
stripping builds), `node:test`; Playwright is used for browser e2e only.

## Development

```sh
node scripts/gen.mjs            # regenerate sandbox runtime modules after editing src/
deno check src/                 # types
deno task test                  # unit tests (node:test)
node scripts/build.mjs          # dist/ (browser ES modules, kit.css, runtime.html)
node scripts/build-types.mjs    # dist/**/*.d.ts (needs typescript: TS_PATH)
node scripts/check-compat.mjs   # the .d.ts under TypeScript 4.8 with Angular 15's settings
(cd examples/angular15 && npm ci && npm run build:e2e)   # host apps for e2e (optional locally)
(cd examples/svelte5 && npm ci && npm run build:e2e)
node e2e/run.mjs                # Chromium, Firefox, WebKit (needs Playwright, dev only)
node scripts/check-deps.mjs     # the zero-dependency rule
```

## License

Apache-2.0
