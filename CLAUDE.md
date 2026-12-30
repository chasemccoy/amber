# CLAUDE.md

Guidance for working in the **amber** codebase.

## What this is

amber turns a URL into a self-contained, de-junked offline folder: an
`index.html` + local `assets/` tree with every reference rewritten to a local
path, the junk (ads, cookie banners, trackers) removed, and embedded media
downloaded as a real file. The design splits the work in two: deterministic
Node does the mechanical capture/rewrite/package; `claude-sonnet-4-6` does the
judgement (what's junk, what's the main content, which embeds are real media).

## Commands

```bash
pnpm install
pnpm exec playwright install chromium   # one-time, for the render backend

pnpm archive <url>     # one-shot pipeline (src/cli.ts) — capture, plan, clean, package
pnpm agent <url>       # local agentic loop (agent/agent.ts) — Claude drives the tools

pnpm test              # deterministic unit tests — no key, no network, no browser
pnpm typecheck         # tsc --noEmit
pnpm evals             # vitest-evals judgement suite (LLM/agent suites need a key)
pnpm build             # tsup → dist/ (only needed for publishing; dev runs tsx directly)
```

Always run `pnpm typecheck` and `pnpm test` after changing `src/`. After
touching the planner/agent/judges, run `pnpm evals` (it makes real API calls and
needs `ANTHROPIC_API_KEY`).

## Architecture

Two entry points share the same capture/clean code:

- **Pipeline** (`pnpm archive`) — one structured-output call returns a plan that
  the pipeline applies. Stages in `src/pipeline.ts` `archiveUrl()`/`finishArchive()`:
  1. **Capture** — `src/render.ts` (Playwright) + `src/capture.ts`. Backend is
     `auto` by default: static `fetch` first, escalating to a headless-Chromium
     render only when the page looks client-rendered (`assessRendering`).
  2. **Plan** — `src/planner.ts`. `llmPlan()` judges the *raw pre-capture* HTML
     (`messages.parse` + a Zod schema); `heuristicPlan()` is the no-key fallback.
     The plan includes `preserveRuntime` — Claude's judgement of whether the
     page's presentation needs its JS at view time. Plan resolution happens in
     `archiveUrl()` (via `resolvePlan()`), *before* clean/localise, so a true
     verdict can re-capture the page in keep-js mode (`--keep-js` forces it,
     `--no-keep-js` forbids it; auto-escalation needs esbuild + Playwright and
     is skipped under `--static`). Only the LLM plan sets it; heuristics never
     escalate. A wrong "no" is caught later by measurement: before committing a
     static archive, `inspectArchive()` (render.ts) opens it and
     `hiddenShare()` scores how much laid-out content is invisible (opacity 0 /
     visibility hidden, over a grid so carousels and menus don't count);
     at `MOSTLY_HIDDEN` or more, `finishArchive` throws and `archiveUrl`
     retries with keep-js and the same plan. Real static archives score 0-6%,
     a page waiting on its reveal script ~99%. Applies to `--no-llm` too.
     The judgement itself is guarded by `evals/runtime.eval.ts` (fixtures in `shared.ts`
     `RUNTIME_FIXTURES` — the false cases are deliberately tempting).
  3. **Clean & localise** — junk is removed *before* assets are downloaded, so
     junk-only bytes are never fetched: `removeJunk()` (protecting the plan's
     media embeds via `mediaTargets()`) + `stripStatic()` (unconditional:
     `<script>`/`<noscript>`/preconnect & prefetch hints, `on*` handlers,
     `javascript:` hrefs, comments), then `captureAssets()` walks the surviving
     DOM, downloads every referenced asset (incl. `url()` in `<style>` blocks
     and `.css` files), and rewrites refs to **relative local paths**
     (`<a href>`/`<iframe src>` left alone; `<script src>` never downloaded),
     then `swapMedia()` downloads embeds via yt-dlp and swaps them in.
     `applyPlan()` in `src/clean.ts` still composes swap→junk→strip in one call
     for tests/evals that clean an already-captured DOM.
  4. **Package** — writes `index.html`, `plan.json`, `manifest.json`, and a
     `thumbnail.jpg` (live-render viewport when a browser ran, else a
     screenshot of the staged archive via `inspectArchive()`; excluded from
     the content hash so dedupe still works). After commit, both entry points
     (and agent mode) rebuild the **library index** — `src/library.ts` scans
     the slug folders' manifests and writes a browsable `index.html` at the
     archive root (`amber index` rebuilds it manually). Pure projection: the
     folders are the database, no state file. Tagging is filing-oriented
     (discipline-altitude, spaces not hyphens — rules live in the planner
     prompt) and converges: `resolvePlan` feeds `libraryTags(outRoot)` into
     every planning call so the model reuses the library's vocabulary.
     Before commit, `verifyArchive()` (`src/verify.ts`) opens the staged archive
     over localhost with outside requests aborted, in three views (desktop,
     dark 2x, phone 3x), and writes the result to `manifest.selfCheck`. Outside
     loads and missing files are problems; iframes (left live by design),
     assets already in the manifest as failed, and script errors are notes. It
     reports, never blocks. `amber verify` runs it over a library, read-only.
     Agent mode doesn't self-check.

  **Keep-js mode** (`src/keepjs.ts`) — preserves a page's own runtime when the
  experience *is* the JS (WebGL, scroll choreography). During the Playwright
  render (with `deterministicRandom` — Math.random seeded identically in render
  and replay — plus a denser auto-scroll), every response is recorded; then:
  trackers removed by heuristic, module scripts flattened to one classic IIFE
  via esbuild (recorded responses as the virtual fs, network fallback for lazy
  chunks), a replay shim injected (patches fetch/XHR from an embedded response
  map; remaps every runtime-constructed load — element src/poster/href,
  inline-style `url()`, `document.write`'d tags — through an asset map with
  nearest-variant fallback, failing closed on misses; stubs
  beacons/WebSocket), runtime-only assets
  localised with numeric-sequence gap-filling, and finally
  `finalizeKeepJsDelivery()` collapses everything into ONE self-contained
  `index.html` with assets as data: URIs — that's what lets canvas/WebGL run
  from a double-clicked file:// page (file:// taints local media otherwise).
  The inliner STREAMS the output (DOM holds `@@AMBER[rel]@@` tokens, expanded
  from disk in slices) — building the base64 in-memory OOMs Node on real
  sites; when it writes index.html itself, finishArchive must not clobber it.
  Assets ≥32KB that the DOM already holds are stored once: their asset-map
  entry is a pointer (`@dom:<id>:src|poster|css|url:<n>`) the shim resolves
  from the element. The `url:<n>` ordinal counts `url(data:` in the <style>'s
  text, so the build-side count and the shim's must stay in step. Inlined
  `defer` scripts move to the end of <body> (`defer` is ignored without src),
  after `window.__amberParsed()` has collected those payloads.
  Past `INLINE_CAP_BYTES` (200MB raw; `AMBER_INLINE_CAP` overrides, mainly for
  testing) the folder layout is kept plus a double-clickable
  `View archive.command` (a `#!/bin/sh` wrapper around `node -e` — running the
  file through node directly breaks under any ancestor `"type": "module"`).
  `amber serve` (`src/serve.ts`) serves any archive on 127.0.0.1. esbuild is an
  optional peer dep like Playwright (in devDependencies for repo work);
  `amber doctor` reports it. Keep-js contract: the recorded session replays
  offline; behaviour beyond it is best-effort. Extension path and agent mode
  don't support keep-js.
  **Wayback captures** (`src/wayback.ts`, `archiveWayback()` in pipeline.ts) —
  a `web.archive.org` target URL or `--at <date|latest>` archives a historical
  version. Built on Wayback's `id_` raw modifier (`/web/<ts>id_/<url>` returns
  the capture's ORIGINAL bytes, unrewritten); the page is fetched that way and
  every asset goes through the Capturer's `resolveUrl` hook to the same
  modifier at the served timestamp. No discovery API: Wayback's own 302 to
  the nearest capture IS the lookup (`--at latest` = nearest to now; the
  Availability API misses bare hosts and CDX is slow). Facts from live probing
  that the code depends on: Location keeps `id_` and embeds the real 14-digit
  stamp; `Memento-Datetime` is on every replayed capture (including archived
  404s) and absent from Wayback's own "not archived" 404; the served original
  URL is canonicalised (`www.` added, trailing slash DOUBLED, `:80`) —
  `canonicalOriginalUrl()` cleans it; the original Content-Type is promoted to
  the live header with charset only if the origin sent one; throttling is TCP
  connection refusal after ~10 rapid requests — hence
  `fetchRetrying` retries network errors with backoff and Wayback fetches are
  spaced (`WAYBACK_REQUEST_DELAY_MS`). A 429 without `Memento-Datetime` is a
  block on the whole connection (seen December 2026, lasting many hours):
  `WaybackRefusedError` ends the archive at the first one, with no retry and
  no fallback to another mode. The manifest gets `snapshotAt` (the
  capture's moment — the snapshot's EFFECTIVE date) and `wayback` provenance;
  `commitSnapshot` files a capture older than the current latest straight into
  `versions/` (root = newest effective date; `--overwrite` on an older
  capture replaces THAT version, never the root), and the library index dates
  the row by `snapshotAt` with a "wayback" mark. Static by default; with
  keep-js (forced or plan-decided) the page is rendered in Chromium at its
  ORIGINAL url with `RenderOptions.fulfill` answering every request from
  Wayback (`waybackFulfiller`: serialised, spaced, cached, seeded with the
  already-fetched page) — the browser believes it's on the original origin,
  so every recorded URL stays in the original URL space and the normal
  keep-js machinery applies unchanged; backend is recorded as
  `wayback-render`. `--playwright` alone is rejected. The extension path
  delegates Wayback URLs here. Tested against a fake Wayback server in
  `test/archive-url.test.ts`.

  **Charsets** (`src/charset.ts`) — `Response.text()` decodes UTF-8
  unconditionally, so `fetchPage`/Wayback decode bytes via `decodeHtml()`:
  BOM > header charset > `<meta>` > (UTF-8 if valid, else windows-1252), with
  unknown labels falling through and a hand-rolled windows-1252 table (Node's
  decoder leaves 0x80–0x9F as C1 controls). `declareUtf8()` in finishArchive
  replaces the page's charset `<meta>` with `<meta charset="utf-8">` — the
  archive is written as UTF-8, and a surviving `charset=EUC-JP` mojibakes it.
- **Agent** (`pnpm agent`, or `amber agent` from the npm install — src/cli.ts
  lazy-imports `agent/agent.js` so plain archives never load the SDK tool
  runner) — `agent/agent.ts` `runAgentLoop()`, a `beta.messages.toolRunner`
  loop with 7 tools (get_dom_outline, inspect, list_embeds, remove,
  download_and_swap, set_main_content, finalize). For awkward pages where the
  model benefits from looking closer. Requires a key (no heuristic fallback)
  and always renders with Playwright. Runs on a machine you own (direct
  egress, browser cookies for yt-dlp). Writes a leaner manifest and no
  `plan.json`.

## Output layout

`<outRoot>/<slug>/` — slug is `host` (with leading `www.` stripped) + `pathname`,
sanitised, ≤80 chars (`slugifyUrl`). Default `outRoot` is `~/Documents/Archives`
(CLI `-o` / `AMBER_ARCHIVE_DIR` override it); the CLI and the extension's native
host share this default.

```
<outRoot>/<slug>/
├── index.html       # cleaned, faithful to the original (no injected provenance)
├── assets/{images,static,media}/
├── plan.json        # the applied judgement (pipeline only)
├── manifest.json    # source/final URL, capturedAt, contentHash, backend, tags, asset list, errors, cleanReport
│                    # (+ snapshotAt and wayback provenance for Wayback captures)
└── versions/        # older snapshots, each a full self-contained archive
    └── <YYYYMMDDTHHMMSSZ>/   # named from that snapshot's EFFECTIVE date (snapshotAt, else capturedAt; second precision)
```

Asset filenames are `<basename>-<8-char sha1 of full URL><ext>` (`slugFor`), so
distinct URLs never collide and the same URL is downloaded once (cached).

**Versioning** (`src/snapshot.ts`). Every archive is built in a `.amber-tmp-*`
staging dir under `outRoot`, then `commitSnapshot()` promotes it: the newest
snapshot lives at the slug root (so `<slug>/index.html` is always latest and the
extension/library see no layout change), and the previous latest rotates into
`versions/<effective date>/`. A capture whose effective date is OLDER than the
root's (a Wayback backfill) is filed straight into `versions/` instead. The set
of folders *is* the history — there is no index file; derive the timeline by
reading each snapshot's `manifest.json`. Re-archiving identical content at the
same point on the timeline is skipped (compared via `manifest.contentHash`, a
sha256 of `index.html` + asset bytes that ignores `manifest.json`/`plan.json`).
`--overwrite` replaces the latest in place without rotating it into
`versions/` (on a backfill: replaces that version's CONTENTS, keeping the
directory node — under iCloud-synced Documents, deleting the folder, or
renaming it aside and then deleting it, gets it resurrected as an empty
"<id> 2" twin). Both entry points share this: the pipeline via
`finishArchive()`, the agent via `runAgent()`.

## Packaging (npm)

Published as **`in-amber`**; the installed command is **`amber`**
(`bin/amber.js`, a `#!/usr/bin/env node` wrapper that imports `dist/cli.js`).
`pnpm build` (tsup) bundles `src/cli.ts` + `src/index.ts` into `dist/` with a
rolled-up `dist/index.d.ts`; `prepublishOnly` runs typecheck + test + build.
Only `bin/` and `dist/` ship. **Playwright is an optional peer dependency** —
kept in devDependencies for repo work, but a plain `npm i -g in-amber` skips it;
`render.ts` `loadChromium()` throws a friendly `AmberError` (src/errors.ts) when
it's missing, `auto` mode degrades to the static capture, and `amber doctor`
(src/doctor.ts) reports key/Playwright/yt-dlp/ffmpeg/output-dir status. The CLI
prints `AmberError`s message-only; other errors keep their stack.

**Releases** are tag pushes: add a `## X.Y.Z — date` section to CHANGELOG.md
(the workflow FAILS without one — the GitHub release sources its notes from
it), bump `version`, commit, `git tag -a vX.Y.Z -m "..."` (annotated — a
lightweight tag is NOT pushed by `--follow-tags`), `git push --follow-tags`. `.github/workflows/publish.yml` publishes via npm
trusted publishing (OIDC — no token secret) with provenance; local
`npm/pnpm publish` intentionally fails (`publishConfig.provenance` needs CI),
and provenance requires the GitHub repo to stay public. Requires Node ≥ 24.

## Conventions & gotchas

- TypeScript ESM, `.js` extensions in imports (NodeNext). `tsx` runs the source
  directly — there's no build step.
- The SDK Zod helpers (`messages.parse`, `betaZodTool`) require
  `@anthropic-ai/sdk` ≥ 0.104 **and Zod 4** — Zod 3 produces a wall of type
  errors. cheerio's element type comes from `domhandler`, not `cheerio`.
- Model id is `claude-sonnet-4-6` (overridable with `--model` or `AMBER_MODEL`).
- **Prompt caching breakpoints differ by entry point, on purpose.** Caching is a
  prefix match, so the marker goes wherever the *stable* prefix ends. The
  planner pins it to the system block (`system: [{...cache_control}]`) because
  its tail is up to 400k chars of unique-per-page HTML — top-level
  `cache_control` there would cache that HTML on every run and never read it.
  The agent does the opposite: top-level `cache_control` lets the breakpoint
  travel with the growing tool-runner conversation, which is where its spend
  is. `AMBER_DEBUG_CACHE=1` prints per-call write/read/uncached token counts
  (`reportCacheUsage` in planner.ts) — caching fails silently below the model's
  1024-token minimum, so verify rather than assume after touching either
  prompt. Measured on claude-sonnet-4-6: the planner's cached prefix is 1795
  tokens (the output schema renders ahead of `system`, so the 1065-token system
  prompt is not carrying it alone) and the agent's first turn writes 1674.
  Both clear the minimum, but the agent's *system prompt alone* is only 419 —
  it qualifies solely because the tool schemas sit in the same prefix.
- The plan is a first-class artifact: `--plan plan.json` replays a saved plan;
  `--no-llm` forces heuristics; `--static` / `--playwright` force a backend.
- Env: `ANTHROPIC_API_KEY` (plan/agent), `AMBER_INSECURE_TLS=1` (trusted MITM
  proxy → `ignoreHTTPSErrors` + yt-dlp `--no-check-certificates`),
  `AMBER_MEDIA_FORMAT` (yt-dlp format when there's no ffmpeg to mux).
- External deps: `yt-dlp` on PATH for media; Playwright Chromium for the render
  backend; ffmpeg optional (for muxing separate video+audio streams).
- Evals score the *judgement* with functional judges (apply the plan to a
  fixture, check the observable result), not selector string-matching. The
  helper to read tool calls off a run is `toolCalls(run.session)` — there is no
  top-level `run.toolCalls`.

## Tests

`test/*.test.ts` run via `node --test` and are fully deterministic (no key,
network, or browser) — keep them that way. The keep-js replay shim is tested
for real in `test/shim.test.ts`: applyKeepJs builds the page, and the injected
shim script executes in a `node:vm` sandbox with a stub DOM — every shim
behavior exists because a real site broke without it, so pin new ones there. `evals/*.eval.ts` gate the LLM and
agent suites behind `ANTHROPIC_API_KEY` and skip without it.
