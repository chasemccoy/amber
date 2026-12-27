/**
 * Keep-js mode: instead of stripping scripts, preserve the page's own runtime
 * so JS-choreographed sites (canvas heroes, scroll animation, WebGL) still
 * work offline. Claude's plan decides per page (`preserveRuntime`);
 * --keep-js/--no-keep-js override. Three moves:
 *
 *   1. Classify — tracker/analytics scripts are removed by heuristic; the
 *      page's app code is kept.
 *   2. Flatten — module scripts can't load from file:// (CORS blocks module
 *      imports for opaque origins), so every <script type="module"> is bundled
 *      with esbuild into ONE classic IIFE script, using the bytes the
 *      Playwright render already downloaded as a virtual filesystem (with a
 *      network fallback for lazy chunks the render never triggered).
 *   3. Replay — xhr/fetch responses recorded during the render are embedded in
 *      the page, and a shim (REPLAY_SHIM, regression-tested in
 *      test/shim.test.ts) patches the network APIs to answer from that map,
 *      so code that renders from runtime data still works offline. Anything
 *      not captured fails closed — a synthetic 504, never a network call.
 *
 * The contract is "the recorded session works offline"; dynamic behaviour
 * beyond what the render exercised is best-effort.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import { USER_AGENT, SEEDED_RANDOM_SNIPPET, type RenderedResource } from "./render.js";
import { MIME } from "./serve.js";
import { AmberError } from "./errors.js";

/**
 * esbuild is an optional peer dependency (same pattern as Playwright): plain
 * `npm i -g in-amber` installs skip its ~10MB of platform binaries, and only
 * keep-js needs it. Missing module → an error that says how to opt in.
 */
async function loadEsbuild(): Promise<typeof import("esbuild")> {
  try {
    return await import("esbuild");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw err;
    throw new AmberError(
      "keep-js needs esbuild to flatten the page's module scripts.\n" +
        "  Install it:  npm install -g esbuild",
    );
  }
}

/** Whether keep-js can run (esbuild importable) — used by auto-escalation. */
export async function keepJsAvailable(): Promise<boolean> {
  try {
    await import("esbuild");
    return true;
  } catch {
    return false;
  }
}

export interface KeepJsReport {
  trackersRemoved: number;
  modulesBundled: number;
  inlineModulesBundled: number;
  classicKept: number;
  /** Lazy chunks not fetched during the render, pulled at bundle time. */
  chunksFetched: number;
  /** xhr/fetch responses embedded for the replay shim. */
  replayEntries: number;
  /** Server-rendered <use> references pointed at an inlined SVG sprite. */
  spritesInlined?: number;
  /** Runtime-loaded resources (JS-constructed URLs) localised for the src shim. */
  runtimeAssets: number;
  /**
   * True when the archive was collapsed into a single self-contained
   * index.html (assets inlined as data: URIs). Single-file is what makes
   * WebGL/canvas work from a double-clicked file:// page — data: resources
   * are same-origin, so nothing taints. False -> the folder layout was kept
   * (assets exceeded the inline cap) and a "View archive.command" launcher
   * was written instead.
   */
  singleFile: boolean;
  /** Raw asset bytes inlined (0 when singleFile is false). */
  inlinedBytes: number;
  /**
   * Assets fetched to complete numeric sequences (scroll-scrubbed frame sets —
   * the render only triggers the frames its scroll positions hit, but the
   * URL pattern gives away the rest).
   */
  sequenceFilled: number;
  bundleBytes: number;
  warnings: string[];
}

export interface KeepJsOptions {
  /** Final page URL — base for resolving script srcs and import specifiers. */
  pageUrl: string;
  /** Bytes the render already downloaded, keyed by fragmentless URL. */
  resources: Map<string, RenderedResource>;
  /** Archive staging root (assets/ is created under it). */
  rootDir: string;
  /** URL of the first external module script — the base import.meta.url gets. */
  entryUrl?: string;
  log?: (m: string) => void;
}

// Third-party analytics/consent/ads — removed even in keep-js mode. The point
// of the flag is the page's own runtime, not its surveillance.
const TRACKER_SRC =
  /googletagmanager|google-analytics|gtag\/js|doubleclick|adsbygoogle|facebook\.net|fbevents|hotjar|clarity\.ms|segment\.(?:com|io)|cdn\.segment|plausible\.io|usefathom|matomo|mixpanel|amplitude|fullstory|intercom(?:cdn)?\.|sentry(?:-cdn)?\.|newrelic|cookiebot|cookielaw|onetrust|consentmanager|quantserve|scorecardresearch|chartbeat|parsely|criteo|taboola|outbrain|tellapart|isolated-segment/i;
// The last three are the 2000s-era Google Analytics snippets (document.write
// of ga.js, _gat._getTracker, _gaq.push) and TellApart retargeting.
const TRACKER_INLINE =
  /\b(?:gtag\(|dataLayer\s*[.=[]|fbq\(|_paq\b|ga\(['"]create|_hsq\b|heap\.load|mixpanel\.init|amplitude\.getInstance|_gat\.|_gaq\b)|google-analytics\.com|tellapart/i;

// Non-executing script types that must survive untouched (structured data).
const DATA_SCRIPT_TYPE = /json|template/i;

function isExecutable(type: string | undefined): boolean {
  if (!type) return true;
  const t = type.trim().toLowerCase();
  return t === "" || t === "text/javascript" || t === "application/javascript" || t === "module";
}

/**
 * Remove tracker scripts from raw page HTML BEFORE a keep-js render. The
 * render must execute exactly the script set the archive will replay: a
 * tracker stripped only afterwards (classify, in applyKeepJs) has already
 * run during the recording — consumed Math.random draws, written DOM — so
 * every seeded choice made after it (evernote 2010's green-or-blue download
 * button) comes out differently offline. Same heuristics as classify, which
 * still catches whatever a page injects at runtime.
 */
export function stripTrackers(html: string): { html: string; removed: number } {
  const $ = cheerio.load(html);
  let removed = 0;
  for (const el of $("script").toArray()) {
    const type = $(el).attr("type");
    if (type && DATA_SCRIPT_TYPE.test(type)) continue;
    if (!isExecutable(type)) continue;
    const src = $(el).attr("src");
    if (src ? TRACKER_SRC.test(src) : TRACKER_INLINE.test($(el).html() ?? "")) {
      $(el).remove();
      removed++;
    }
  }
  // Untouched pages keep their exact bytes — re-serialising is not free.
  return { html: removed ? $.html() : html, removed };
}

export async function applyKeepJs($: CheerioAPI, opts: KeepJsOptions): Promise<KeepJsReport> {
  const log = opts.log ?? (() => {});
  const report: KeepJsReport = {
    trackersRemoved: 0,
    modulesBundled: 0,
    inlineModulesBundled: 0,
    classicKept: 0,
    chunksFetched: 0,
    replayEntries: 0,
    runtimeAssets: 0,
    sequenceFilled: 0,
    singleFile: false,
    inlinedBytes: 0,
    bundleBytes: 0,
    warnings: [],
  };

  // -- 1. classify ---------------------------------------------------------
  // Analytics iframes (Segment's isolated-segment.html and friends) are not
  // scripts, but they are the same surveillance — and offline they only
  // produce CSP errors.
  for (const el of $("iframe[src]").toArray()) {
    if (TRACKER_SRC.test($(el).attr("src")!)) {
      $(el).remove();
      report.trackersRemoved++;
    }
  }
  const moduleParts: Array<{ kind: "url"; url: string } | { kind: "inline"; code: string }> = [];
  for (const el of $("script").toArray()) {
    const type = $(el).attr("type");
    if (type && DATA_SCRIPT_TYPE.test(type)) continue; // ld+json etc.
    if (!isExecutable(type)) continue;
    const src = $(el).attr("src");
    const inline = $(el).html() ?? "";

    if (src && TRACKER_SRC.test(src)) {
      $(el).remove();
      report.trackersRemoved++;
      continue;
    }
    if (!src && TRACKER_INLINE.test(inline)) {
      $(el).remove();
      report.trackersRemoved++;
      continue;
    }

    if ((type ?? "").trim().toLowerCase() === "module") {
      if (src) {
        const abs = resolveUrl(src, opts.pageUrl);
        if (abs) {
          moduleParts.push({ kind: "url", url: abs });
          report.modulesBundled++;
        } else {
          report.warnings.push(`unresolvable module src: ${src}`);
        }
      } else if (inline.trim()) {
        moduleParts.push({ kind: "inline", code: inline });
        report.inlineModulesBundled++;
      }
      $(el).remove(); // replaced by the flattened bundle below
    } else {
      // Classic scripts (external or inline) run fine from file:// — external
      // ones are localised by captureAssets like any other asset.
      report.classicKept++;
    }
  }

  // -- 2. flatten modules into one classic script --------------------------
  if (moduleParts.length > 0) {
    const entry = moduleParts
      .map((p) => (p.kind === "url" ? `import ${JSON.stringify(p.url)};` : p.code))
      .join("\n");
    const entryUrl = moduleParts.find((p): p is { kind: "url"; url: string } => p.kind === "url")?.url;
    const bundled = await bundleModules(entry, { ...opts, entryUrl }, report);
    if (bundled) {
      const name = `app-bundle-${crypto.createHash("sha1").update(bundled.js).digest("hex").slice(0, 8)}`;
      const rel = `assets/static/${name}.js`;
      const abs = path.join(opts.rootDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bundled.js);
      report.bundleBytes = Buffer.byteLength(bundled.js);
      if (bundled.css) {
        const cssRel = `assets/static/${name}.css`;
        fs.writeFileSync(path.join(opts.rootDir, cssRel), bundled.css);
        $("head").append(`<link rel="stylesheet" href="${cssRel}" data-amber="bundle">`);
      }
      // Modules are deferred; an end-of-body classic script is the closest
      // classic equivalent (DOM is parsed by the time it runs).
      $("body").append(`<script src="${rel}" data-amber="bundle"></script>`);
      log(`      [keep-js] flattened ${moduleParts.length} module script(s) -> ${rel} (${report.bundleBytes} bytes)`);
    }
  }

  // -- 2b. SVG sprites ------------------------------------------------------
  // Server-rendered <use href="/sprite.svg#id"> is fetched by the parser
  // before any script runs, and offline that file is either gone or a data:
  // URI Chrome won't load in <use>. Inline each recorded sprite once and point
  // the references at the local #id. (Script-created <use> is the shim's job.)
  report.spritesInlined = inlineSvgSprites($, opts.pageUrl, opts.resources);

  // -- 3. replay shim for runtime-fetched data -----------------------------
  const replay: Array<{ url: string; ct: string; b: string }> = [];
  for (const [url, res] of opts.resources) {
    if (res.resourceType === "xhr" || res.resourceType === "fetch") {
      replay.push({ url, ct: res.contentType, b: res.body.toString("base64") });
    }
  }
  replay.sort((a, b) => (a.url < b.url ? -1 : 1)); // byte-stable across runs, for snapshot dedupe
  report.replayEntries = replay.length;
  // The shim is injected even with zero entries — it's also what keeps
  // uncaptured fetches from hitting the network (they get a synthetic 504).
  const dataJson = JSON.stringify({ base: opts.pageUrl, entries: replay })
    // A "</script>" inside a body would end the data element early.
    .replace(/</g, "\\u003c");
  $("head").prepend(
    `<script type="application/json" id="amber-replay-data">${dataJson}</script>` +
      `<script data-amber="shim">${REPLAY_SHIM}</script>`,
  );

  return report;
}

/**
 * Second keep-js pass, run AFTER captureAssets: localise every resource the
 * render recorded that nothing in the final DOM references (the app loads them
 * by constructing URLs at runtime — video.src = "/films/x.mp4"), then embed a
 * url -> local-path map the shim's src patches consult. Module chunks are
 * skipped when they were flattened into a bundle, which already contains them.
 * Without one, scripts are the app's lazy chunks, and webpack removes their
 * tags once they've run, so the recording is the only trace of them.
 */
export async function injectRuntimeAssets(
  $: CheerioAPI,
  cap: { ensureAsset(url: string): Promise<{ url: string; localPath: string; ok: boolean } | null>; assets: Array<{ url: string; localPath: string; ok: boolean }> },
  resources: Map<string, RenderedResource>,
  report: KeepJsReport,
): Promise<void> {
  const known = new Set(cap.assets.map((a) => a.url));
  const bundled = report.modulesBundled + report.inlineModulesBundled > 0;
  const SKIP = new Set(["document", ...(bundled ? ["script"] : []), "xhr", "fetch", "ping", "beacon", "websocket", "eventsource"]);
  await fillNumericSequences(resources, report);
  for (const [url, res] of resources) {
    if (SKIP.has(res.resourceType ?? "")) continue;
    if (known.has(url)) continue;
    if (res.resourceType === "script" && TRACKER_SRC.test(url)) continue;
    const asset = await cap.ensureAsset(url);
    if (asset?.ok) report.runtimeAssets++;
  }
  const map: Record<string, string> = {};
  // Sorted so the embedded JSON is byte-stable across runs — resource arrival
  // order isn't, and snapshot dedupe compares bytes.
  for (const a of [...cap.assets].sort((x, y) => (x.url < y.url ? -1 : 1))) {
    if (a.ok && a.localPath) map[a.url] = a.localPath;
  }
  const json = JSON.stringify(map).replace(/</g, "\\u003c");
  // First thing in <head>, ahead of the shim: a page's own head scripts start
  // loading things immediately (Google's loader document.write's jQuery on
  // evernote.com 2010), and the shim reads this map lazily on that first load.
  $("head").prepend(`<script type="application/json" id="amber-asset-map">${json}</script>`);
}

/**
 * Scroll-scrubbed sites map scroll position to frame N of an image sequence
 * (`/films/x/1536/f_310.webp`), so the render only records the frames its
 * scroll positions happened to hit. The URLs are a numeric sequence, though:
 * when ≥5 recorded URLs differ only in one number, fetch the gaps between the
 * observed min and max (network is still available at archive time). Misses
 * are skipped silently — probing, not scraping.
 */
async function fillNumericSequences(
  resources: Map<string, RenderedResource>,
  report: KeepJsReport,
  caps: { perGroup: number; total: number } = { perGroup: 600, total: 2000 },
): Promise<void> {
  // Last run of digits in the pathname is the frame counter.
  const NUM = /^(.*\/[^/?]*?)(\d+)([^/\d?]*)(\?.*)?$/;
  const groups = new Map<string, { width: number; values: number[]; prefix: string; suffix: string; query: string; type?: string }>();
  for (const [url, res] of resources) {
    if (res.resourceType && !["image", "media", "other", "font"].includes(res.resourceType)) continue;
    const m = NUM.exec(url);
    if (!m) continue;
    const [, prefix, num, suffix, query = ""] = m;
    const key = `${prefix}#${suffix}${query}`;
    const g = groups.get(key) ?? { width: num!.length, values: [], prefix: prefix!, suffix: suffix!, query, type: res.resourceType };
    g.values.push(parseInt(num!, 10));
    g.width = Math.max(g.width, num!.length);
    groups.set(key, g);
  }

  let total = 0;
  for (const g of groups.values()) {
    if (g.values.length < 5 || total >= caps.total) continue;
    const sorted = [...new Set(g.values)].sort((a, b) => a - b);
    let step = Infinity;
    for (let i = 1; i < sorted.length; i++) step = Math.min(step, sorted[i]! - sorted[i - 1]!);
    if (!Number.isFinite(step) || step < 1) continue;
    const have = new Set(sorted);
    let filled = 0;
    for (let n = sorted[0]!; n <= sorted[sorted.length - 1]! && filled < caps.perGroup && total < caps.total; n += step) {
      if (have.has(n)) continue;
      const url = `${g.prefix}${String(n).padStart(g.width, "0")}${g.suffix}${g.query}`;
      try {
        const got = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
        if (!got.ok) continue;
        resources.set(url, {
          contentType: got.headers.get("content-type") ?? "",
          body: Buffer.from(await got.arrayBuffer()),
          resourceType: g.type ?? "other",
        });
        filled++;
        total++;
      } catch {
        /* speculative — a miss is fine */
      }
    }
    report.sequenceFilled += filled;
  }
}

/**
 * Raw asset bytes above which single-file inlining is skipped. Base64 expands
 * 4/3x and the biggest chunk (the runtime asset map) must survive as ONE
 * JavaScript string — V8 caps strings around ~512MB — so 200MB raw (~270MB
 * encoded) leaves real headroom before the cliff.
 */
export const INLINE_CAP_BYTES = 200 * 1024 * 1024;

/** url(...) inside CSS — local copy of capture.ts's pattern to avoid a cycle. */
/**
 * Assets at least this big are stored once in a single-file archive: when the
 * DOM already carries the payload, the asset map points at it ("@dom:…")
 * instead of holding a second base64 copy. Small ones stay in the map, where
 * they are available to scripts that run before the body has been parsed.
 */
const DOM_REF_MIN_BYTES = 32 * 1024;

const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

/**
 * Final keep-js delivery step, run after every asset is on disk and the DOM is
 * final. Default: collapse the archive into ONE self-contained index.html by
 * rewriting every assets/ reference (attributes, srcset, CSS url(), the
 * flattened bundle, the runtime asset map) to a data: URI, then deleting
 * assets/. data: resources are same-origin, so WebGL/canvas keep working from
 * a double-clicked file:// page — the folder layout can't offer that.
 * Over the cap: keep the folder and write a double-clickable
 * "View archive.command" that serves it on localhost instead.
 *
 * Memory: the base64 payload (~4/3x the asset bytes) must never exist in the
 * DOM or in one serialized string — that OOMs Node on real sites. Instead the
 * DOM gets small `@@AMBER[relpath]@@` tokens, and the final index.html is
 * STREAMED to disk, expanding each token from its file as it passes. Peak
 * memory is one asset's base64, not the archive's.
 *
 * In single-file mode this function writes index.html itself — the caller
 * must skip its own write when `report.singleFile` comes back true.
 */
export function finalizeKeepJsDelivery(
  $: CheerioAPI,
  rootDir: string,
  report: KeepJsReport,
  opts?: { capBytes?: number },
): void {
  // AMBER_INLINE_CAP (bytes) overrides the cap — mainly for testing the
  // launcher fallback without a >200MB site.
  const envCap = Number(process.env.AMBER_INLINE_CAP);
  const cap = opts?.capBytes ?? (Number.isFinite(envCap) && envCap > 0 ? envCap : INLINE_CAP_BYTES);
  const assetsDir = path.join(rootDir, "assets");
  const total = dirBytes(assetsDir);
  if (total > cap) {
    writeLauncher(rootDir);
    report.singleFile = false;
    return;
  }

  const isAssetRef = (v: string) => v.startsWith("assets/");
  const token = (rel: string) => `@@AMBER[${path.posix.normalize(rel)}]@@`;
  const tokenizeCssUrls = (css: string, cssDirRel: string): string =>
    css.replace(CSS_URL, (m, _q, ref) => {
      if (/^(data:|https?:|#|@@AMBER)/i.test(ref)) return m;
      // css url()s are relative to the stylesheet's own directory
      const rel = path.posix.normalize(path.posix.join(cssDirRel, ref));
      return isAssetRef(rel) ? `url(${token(rel)})` : m;
    });

  // Elements the asset map may point into. <noscript>/<template> content is
  // parsed as elements here but is inert text in the browser.
  const live = (el: Parameters<typeof $>[0]) => $(el).closest("noscript, template").length === 0;
  const sizeOf = (rel: string): number => {
    try {
      return fs.statSync(path.join(rootDir, rel.split("/").join(path.sep))).size;
    } catch {
      return -1;
    }
  };
  const domRef = new Map<string, string>();
  let nextId = 0;
  const idOf = (el: Parameters<typeof $>[0]): string => {
    if (!$(el).attr("data-amber-id")) $(el).attr("data-amber-id", String(nextId++));
    return $(el).attr("data-amber-id")!;
  };

  // 1. Stylesheet links -> <style> (their url() refs resolved + tokenized).
  for (const el of $("link[rel~='stylesheet'][href]").toArray()) {
    const href = $(el).attr("href")!;
    if (!isAssetRef(href)) continue;
    const abs = path.join(rootDir, href.split("/").join(path.sep));
    let css: string;
    try {
      css = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const style = $(`<style>${tokenizeCssUrls(css, path.posix.dirname(href))}</style>`);
    const media = $(el).attr("media");
    if (media) style.attr("media", media);
    const usable = live(el);
    $(el).replaceWith(style);
    if (usable && !domRef.has(href)) domRef.set(href, `@dom:${idOf(style)}:css`);
  }

  // 2. Local scripts (the flattened bundle) -> inline. "</script" inside JS
  // only occurs within string/regex literals, where "\/" === "/".
  // The original URL travels along as data-amber-src: bundler runtimes
  // (Turbopack's registerChunk) identify the chunk that just ran by
  // document.currentScript.src, and the shim serves it from there.
  const originalUrlOf = new Map<string, string>();
  try {
    const mapJson = $("#amber-asset-map").html();
    if (mapJson) for (const [url, rel] of Object.entries(JSON.parse(mapJson) as Record<string, string>)) originalUrlOf.set(rel, url);
  } catch {
    /* no map (tests / no runtime pass) — scripts inline without provenance */
  }
  // Browsers ignore `defer` on a script without src, so a deferred script
  // inlined where it stood would run before the body exists (Next.js pages
  // read #__NEXT_DATA__ from it and die). Collect them, to run at the end of
  // <body> in document order — after parsing, as defer promised.
  const deferred: Array<Parameters<typeof $>[0]> = [];
  for (const el of $("script[src]").toArray()) {
    const src = $(el).attr("src")!;
    if (!isAssetRef(src)) continue;
    if ($(el).attr("defer") !== undefined && $(el).attr("async") === undefined && live(el)) deferred.push(el);
    const abs = path.join(rootDir, src.split("/").join(path.sep));
    let js: string;
    try {
      js = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    $(el).removeAttr("src");
    const orig = originalUrlOf.get(src);
    if (orig) $(el).attr("data-amber-src", orig);
    $(el).text(js.replace(/<\/script/gi, "<\\/script"));
  }

  // 3. Every remaining assets/ reference in any attribute (src, href, poster,
  // srcset, …) and in inline/element CSS.
  $("*").each((_, el) => {
    if (el.type !== "tag") return;
    for (const [attr, val] of Object.entries(el.attribs ?? {})) {
      if (!val) continue;
      if (attr === "srcset" || attr === "imagesrcset") {
        const parts = val.split(",").map((part) => {
          const bits = part.trim().split(/\s+/);
          if (bits[0] && isAssetRef(bits[0])) bits[0] = token(bits[0]);
          return bits.join(" ");
        });
        $(el).attr(attr, parts.join(", "));
      } else if (attr === "style") {
        $(el).attr(attr, tokenizeCssUrls(val, "."));
      } else if (isAssetRef(val)) {
        $(el).attr(attr, token(val));
      }
    }
  });
  for (const el of $("style").toArray()) {
    const css = $(el).html();
    if (css) $(el).html(tokenizeCssUrls(css, "."));
  }

  // Which big payloads does the DOM itself now hold? (After step 3, so every
  // reference is a token and the ordinals below match the expanded file.)
  for (const el of $("img[src], video[src], audio[src], source[src], video[poster]").toArray()) {
    if (!live(el)) continue;
    for (const attr of ["src", "poster"]) {
      const rel = /^@@AMBER\[([^\]]+)\]@@$/.exec($(el).attr(attr) ?? "")?.[1];
      if (rel && !domRef.has(rel) && sizeOf(rel) >= DOM_REF_MIN_BYTES) domRef.set(rel, `@dom:${idOf(el)}:${attr}`);
    }
  }
  for (const el of $("style").toArray()) {
    if (!live(el)) continue;
    // The shim finds the payload by counting "url(data:" in the same text.
    let n = 0;
    for (const m of ($(el).html() ?? "").matchAll(/url\((?:data:|@@AMBER\[([^\]]+)\]@@)/g)) {
      const rel = m[1];
      if (rel !== undefined && sizeOf(rel) < 0) continue; // expands to a bare path, not a data: URI
      if (rel && !domRef.has(rel) && sizeOf(rel) >= DOM_REF_MIN_BYTES) domRef.set(rel, `@dom:${idOf(el)}:url:${n}`);
      n++;
    }
  }

  // 4. The runtime asset map: values become tokens so the shim's src patches
  // hand the app same-origin data: resources after expansion.
  const mapEl = $("#amber-asset-map");
  if (mapEl.length) {
    const map = JSON.parse(mapEl.html()!.replace(/\\u003c/gi, "<")) as Record<string, string>;
    for (const [url, rel] of Object.entries(map)) {
      if (!isAssetRef(rel)) {
        delete map[url];
        continue;
      }
      // A stylesheet the app loads at runtime becomes a data: URI, and a
      // data: URI has no directory: its relative url()s (fonts, images) would
      // resolve to nothing. Give the shim a copy with those refs inlined.
      map[url] = domRef.get(rel) ?? (/\.css$/i.test(rel) ? token(selfContainedCss(rootDir, rel)) : token(rel));
    }
    // data: URIs are pure base64 + mime — valid inside JSON strings unescaped.
    mapEl.html(JSON.stringify(map).replace(/</g, "\\u003c"));
  }

  // The body is parsed up to here: let the shim collect the payloads the map
  // points at (before app code can change them), then run deferred scripts,
  // then the flattened module bundle — modules are deferred too.
  if (domRef.size > 0) $("body").append('<script data-amber="parsed">window.__amberParsed&&window.__amberParsed()</script>');
  const bundle = $('script[data-amber="bundle"]').toArray();
  for (const el of [...deferred, ...bundle]) $("body").append($(el));

  // 5. Serialize (small — tokens, not payloads) and stream-expand to disk.
  streamExpandTokens($.html(), rootDir, path.join(rootDir, "index.html"));

  fs.rmSync(assetsDir, { recursive: true, force: true });
  report.singleFile = true;
  report.inlinedBytes = total;
}

/**
 * Write a sibling of the stylesheet at `rel` with every relative url() it
 * contains inlined as a data: URI, and return the copy's relative path —
 * falls back to `rel` itself when there is nothing to inline. Stylesheets are
 * small and their referents are fonts and images, so this is built in memory.
 */
function selfContainedCss(rootDir: string, rel: string): string {
  const abs = path.join(rootDir, rel.split("/").join(path.sep));
  let css: string;
  try {
    css = fs.readFileSync(abs, "utf8");
  } catch {
    return rel;
  }
  const dir = path.posix.dirname(rel);
  let changed = false;
  const out = css.replace(CSS_URL, (m, _q, ref: string) => {
    if (/^(data:|https?:|#|\/\/)/i.test(ref)) return m;
    const target = path.posix.normalize(path.posix.join(dir, ref.split(/[?#]/)[0]!));
    try {
      const bytes = fs.readFileSync(path.join(rootDir, target.split("/").join(path.sep)));
      const mime = (MIME[path.extname(target).toLowerCase()] ?? "application/octet-stream").split(";")[0]!;
      changed = true;
      return `url(data:${mime};base64,${bytes.toString("base64")})`;
    } catch {
      return m;
    }
  });
  if (!changed) return rel;
  const outRel = rel.replace(/\.css$/i, ".inlined.css");
  fs.writeFileSync(path.join(rootDir, outRel.split("/").join(path.sep)), out);
  return outRel;
}

/**
 * Write `html` to `outFile`, replacing each `@@AMBER[rel]@@` token with the
 * data: URI of that file, base64-encoded in slices so no whole-archive string
 * ever exists. Missing files leave the original relative path in place.
 */
function streamExpandTokens(html: string, rootDir: string, outFile: string): void {
  const TOKEN = /@@AMBER\[([^\]]+)\]@@/g;
  const fd = fs.openSync(outFile + ".tmp", "w");
  try {
    let last = 0;
    for (const m of html.matchAll(TOKEN)) {
      fs.writeSync(fd, html.slice(last, m.index));
      last = m.index! + m[0].length;
      const rel = m[1]!;
      const abs = path.join(rootDir, rel.split("/").join(path.sep));
      let size: number;
      try {
        size = fs.statSync(abs).size;
      } catch {
        fs.writeSync(fd, rel); // dangling ref — restore the relative path
        continue;
      }
      const mime = (MIME[path.extname(abs).toLowerCase()] ?? "application/octet-stream").split(";")[0]!;
      fs.writeSync(fd, `data:${mime};base64,`);
      // 24MiB slices (divisible by 3, so each slice base64-encodes cleanly).
      const SLICE = 24 * 1024 * 1024;
      const src = fs.openSync(abs, "r");
      try {
        const buf = Buffer.alloc(Math.min(SLICE, size));
        let read: number;
        while ((read = fs.readSync(src, buf, 0, buf.length, null)) > 0) {
          fs.writeSync(fd, buf.subarray(0, read).toString("base64"));
        }
      } finally {
        fs.closeSync(src);
      }
    }
    fs.writeSync(fd, html.slice(last));
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(outFile + ".tmp", outFile);
}

/**
 * Content hash for keep-js snapshots. The byte-exact hash the static pipeline
 * uses can never match across keep-js runs: the serialized DOM carries
 * mid-flight animation state (a rotate() captured between frames) and the
 * recorded runtime asset set drifts by a few lazy frames per run — so every
 * re-archive would pile up a "new" version. Instead, hash what signals a real
 * change: the page's visible text (scripts/styles excluded), the bytes of
 * every DOM-referenced asset, and the flattened bundle (code changes).
 * Deliberately ignored: animation attribute churn, the runtime-recorded asset
 * set, and replay-map API responses (volatile server fields).
 */
export function keepJsContentHash($: CheerioAPI, rootDir: string, domAssetPaths: string[]): string {
  const h = crypto.createHash("sha256");
  const body = $.root().clone();
  body.find("script, style").remove();
  h.update(body.text().replace(/\s+/g, " ").trim());
  h.update("\0");
  const paths = [...new Set(domAssetPaths)].sort();
  const bundleSrc = $("script[data-amber='bundle']").attr("src");
  if (bundleSrc) paths.push(bundleSrc);
  for (const rel of paths) {
    h.update(rel);
    h.update("\0");
    try {
      h.update(fs.readFileSync(path.join(rootDir, rel.split("/").join(path.sep))));
    } catch {
      /* asset missing — the differing path list already changes the hash */
    }
    h.update("\0");
  }
  return h.digest("hex");
}

function dirBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(p);
    else total += fs.statSync(p).size;
  }
  return total;
}

/**
 * The over-cap fallback: a double-clickable launcher that serves the archive
 * folder on a free localhost port and opens the browser. A shell wrapper
 * passing Node an inline program (-e) — running the file THROUGH node would
 * hit ERR_UNKNOWN_FILE_EXTENSION whenever an ancestor package.json declares
 * "type": "module" (the ESM loader refuses unknown extensions). The inline
 * JS must contain no single quotes: the shell wraps it in them.
 */
function writeLauncher(rootDir: string): void {
  const js = `
const http = require("http"), fs = require("fs"), path = require("path"), cp = require("child_process");
const root = process.argv[1];
const MIME = ${JSON.stringify(MIME)};
const server = http.createServer((req, res) => {
  const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
  let rel = path.normalize(reqPath).replace(/^([/\\\\])+/, "") || "index.html";
  if (rel === ".") rel = "index.html";
  const abs = path.resolve(path.join(root, rel));
  if (abs !== root && !abs.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(abs, (err, body) => {
    if (err) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(abs).toLowerCase()] || "application/octet-stream" });
    res.end(body);
  });
});
server.listen(0, "127.0.0.1", () => {
  const url = "http://127.0.0.1:" + server.address().port + "/";
  console.log("Serving " + root);
  console.log("  " + url + "  (close this window to stop)");
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  cp.exec(opener + " " + url);
});
`.trim();
  if (js.includes("'")) throw new Error("launcher JS must not contain single quotes");
  const script = `#!/bin/sh
# Double-click to view this archive. It starts a tiny local server and opens
# your browser - needed because browsers block WebGL/canvas use of local
# media on file:// pages; over http://127.0.0.1 everything works.
command -v node >/dev/null 2>&1 || {
  echo "This launcher needs Node.js installed (https://nodejs.org)."
  echo "Alternatively run any static server in this folder, e.g.:"
  echo "  python3 -m http.server"
  read -r _
  exit 1
}
DIR="$(cd "$(dirname "$0")" && pwd)"
exec node -e '${js}' "$DIR"
`;
  const file = path.join(rootDir, "View archive.command");
  fs.writeFileSync(file, script, { mode: 0o755 });
}

function inlineSvgSprites($: CheerioAPI, pageUrl: string, resources: Map<string, RenderedResource>): number {
  const inlined = new Map<string, boolean>();
  let refs = 0;
  for (const el of $("use").toArray()) {
    for (const attr of ["href", "xlink:href"]) {
      const v = $(el).attr(attr);
      const hash = v ? v.indexOf("#") : -1;
      if (!v || hash <= 0) continue;
      const abs = resolveUrl(v.slice(0, hash), pageUrl);
      const res = abs ? resources.get(abs) : undefined;
      if (!abs || !res) continue;
      if (!inlined.has(abs)) {
        const inner = /<svg\b[^>]*>([\s\S]*)<\/svg>\s*$/i.exec(res.body.toString("utf8"))?.[1];
        inlined.set(abs, inner !== undefined);
        if (inner === undefined) continue;
        $("body").append(
          `<svg aria-hidden="true" data-amber="sprite" data-src="${abs.replace(/"/g, "&quot;")}" ` +
            `style="position:absolute;width:0;height:0;overflow:hidden">${inner}</svg>`,
        );
      }
      if (inlined.get(abs)) {
        $(el).attr(attr, v.slice(hash));
        refs++;
      }
    }
  }
  return refs;
}

function resolveUrl(raw: string, base: string): string | null {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Bundle the synthetic entry with esbuild, resolving every import against the
 * render's recorded resources; chunks the render never triggered (lazy
 * `import()`s) are fetched from the network at bundle time. Output is a single
 * classic IIFE (plus optional CSS pulled in via JS imports).
 */
async function bundleModules(
  entry: string,
  opts: KeepJsOptions,
  report: KeepJsReport,
): Promise<{ js: string; css: string | null } | null> {
  // Outside the try below on purpose: a missing esbuild is a setup problem the
  // user must hear about, not a page quirk to degrade around.
  const esbuild = await loadEsbuild();

  const loaderFor = (contentType: string, url: string): "js" | "css" | "json" | "dataurl" | "text" => {
    const ct = contentType.split(";")[0]!.trim().toLowerCase();
    if (ct.includes("javascript") || /\.m?js(\?|$)/i.test(url)) return "js";
    if (ct.includes("css") || /\.css(\?|$)/i.test(url)) return "css";
    if (ct.includes("json") || /\.json(\?|$)/i.test(url)) return "json";
    if (ct.startsWith("image/") || ct.startsWith("font/") || ct.includes("octet-stream")) return "dataurl";
    return "text";
  };

  const amberHttp: import("esbuild").Plugin = {
    name: "amber-http",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const base = /^https?:/i.test(args.importer) ? args.importer : opts.pageUrl;
        const url = resolveUrl(args.path, base);
        if (!url) return { external: true }; // data:, bare specifier fallback — leave as-is
        return { path: url, namespace: "amber-http" };
      });
      build.onLoad({ filter: /.*/, namespace: "amber-http" }, async (args) => {
        let res = opts.resources.get(args.path);
        if (!res) {
          const got = await fetch(args.path, { headers: { "User-Agent": USER_AGENT } });
          if (!got.ok) throw new Error(`fetch ${args.path} -> HTTP ${got.status}`);
          res = { contentType: got.headers.get("content-type") ?? "", body: Buffer.from(await got.arrayBuffer()) };
          report.chunksFetched++;
        }
        return { contents: res.body, loader: loaderFor(res.contentType, args.path) };
      });
    },
  };

  // NOTE: pinning `location.*` reads via define was tried and reverted — apps
  // alias `window.location` (define can't reach `loc.pathname`), and a pinned
  // `origin` turns a router's failed-route redirect into a navigation to the
  // LIVE site. SPA routers that hard-navigate on unmatched paths are served
  // correctly by the localhost delivery (path "/"), not by single-file.
  //
  // import.meta.url can't exist in a classic script; define it as the ENTRY
  // MODULE's URL (not the page's) — bundler output resolves co-located assets
  // with `new URL("x.wasm", import.meta.url)`, and those live next to the
  // bundle (/assets/…), not next to the page.
  const define: Record<string, string> = {
    "import.meta.url": JSON.stringify(opts.entryUrl ?? opts.pageUrl),
  };

  try {
    const result = await esbuild.build({
      stdin: { contents: entry, loader: "js", sourcefile: "amber-entry.js" },
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2020",
      outdir: "amber-out",
      logLevel: "silent",
      plugins: [amberHttp],
      define,
    });
    for (const w of result.warnings) {
      report.warnings.push(`esbuild: ${w.text}`);
    }
    let js: string | null = null;
    let css: string | null = null;
    for (const f of result.outputFiles) {
      if (f.path.endsWith(".js")) js = f.text;
      else if (f.path.endsWith(".css")) css = f.text;
    }
    if (!js) {
      report.warnings.push("esbuild produced no JS output — original module tags were dropped");
      return null;
    }
    return { js, css };
  } catch (err) {
    // Bundling failed (top-level await, unresolvable dynamic import, …). The
    // archive still works as a static page; record why the JS is missing.
    report.warnings.push(`module bundling failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Injected inline ahead of everything else. Patches the network APIs so the
 * kept app code replays the recorded session instead of reaching the network:
 * fetch/XHR answer from the embedded map (synthetic 504 on a miss), beacons are
 * swallowed, WebSockets fail cleanly, and every runtime-constructed load —
 * element src/href, inline-style url(), document.write'd tags — goes through
 * the asset map or fails closed.
 */
const REPLAY_SHIM = `${SEEDED_RANDOM_SNIPPET}
(() => {
  var dataEl = document.getElementById('amber-replay-data');
  var DATA = dataEl ? JSON.parse(dataEl.textContent) : { base: location.href, entries: [] };
  var index = new Map(), noQuery = new Map();
  var stripQ = function (u) { return u.split('?')[0]; };
  DATA.entries.forEach(function (e) {
    index.set(e.url, e);
    if (!noQuery.has(stripQ(e.url))) noQuery.set(stripQ(e.url), e);
  });
  // The directory this archive is being viewed from (file:///…/slug/ or
  // http://127.0.0.1:PORT/). Apps often pre-resolve relative asset paths
  // against the DOCUMENT's URL (three.js loaders, new URL(x, import.meta.url)
  // fallbacks) — those arrive here as file:///…/draco/decoder.wasm. Translate
  // anything under the viewing directory back into the ORIGINAL site's URL
  // space so it can hit the recorded maps.
  var DOCDIR = (function () {
    var h = location.href.split(/[?#]/)[0];
    return h.slice(0, h.lastIndexOf('/') + 1);
  })();
  var normalize = function (u) {
    try {
      var x = new URL(u, DATA.base);
      x.hash = '';
      var s = x.toString();
      if (s.indexOf(DOCDIR) === 0) s = new URL(s.slice(DOCDIR.length), DATA.base).toString();
      return s;
    } catch (_) { return String(u); }
  };
  var byPath = null;
  var lookup = function (u) {
    u = normalize(u);
    var hit = index.get(u) || noQuery.get(stripQ(u));
    if (hit) return hit;
    // Cross-host fallback: sites serve assets from a CDN domain picked by a
    // hostname check (lusion.co -> lusion.dev). Offline that check picks the
    // page origin, so match recorded entries by pathname regardless of host.
    if (!byPath) {
      byPath = new Map();
      DATA.entries.forEach(function (e) {
        try {
          var p = new URL(e.url).pathname;
          if (!byPath.has(p)) byPath.set(p, e);
        } catch (_) { /* unparseable key */ }
      });
    }
    try { return byPath.get(new URL(u).pathname) || null; } catch (_) { return null; }
  };
  var bytes = function (b64) {
    var bin = atob(b64), arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  };

  var realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || String(input);
    var hit = lookup(url);
    if (hit) return Promise.resolve(new Response(bytes(hit.b), { status: 200, headers: { 'content-type': hit.ct } }));
    // blob:/data: are page-local (apps fetch blobs they just created) — real
    // fetch handles them without touching the network.
    if (/^(blob:|data:)/i.test(String(url))) return realFetch(input, init);
    return Promise.resolve(new Response('', { status: 504, statusText: 'amber: not captured' }));
  };

  var Emitter = window.EventTarget || function () {};
  function AmberXHR() {
    this.readyState = 0; this.status = 0; this.responseType = '';
    this.responseText = ''; this.response = null;
  }
  AmberXHR.prototype = Object.create(Emitter.prototype || Object.prototype);
  AmberXHR.prototype.open = function (m, u) { this._url = u; this.readyState = 1; };
  AmberXHR.prototype.setRequestHeader = function () {};
  AmberXHR.prototype.getResponseHeader = function (h) {
    return this._hit && String(h).toLowerCase() === 'content-type' ? this._hit.ct : null;
  };
  AmberXHR.prototype.getAllResponseHeaders = function () {
    return this._hit ? 'content-type: ' + this._hit.ct + '\\r\\n' : '';
  };
  AmberXHR.prototype.abort = function () {};
  AmberXHR.prototype.addEventListener = function (t, fn) { (this._ls = this._ls || {})[t] = fn; };
  AmberXHR.prototype.removeEventListener = function () {};
  AmberXHR.prototype.send = function () {
    var self = this;
    this._hit = lookup(this._url);
    setTimeout(function () {
      self.readyState = 4;
      var fire = function (t) {
        if (self['on' + t]) try { self['on' + t](); } catch (_) {}
        if (self._ls && self._ls[t]) try { self._ls[t]({ type: t }); } catch (_) {}
      };
      if (self._hit) {
        self.status = 200;
        var arr = bytes(self._hit.b);
        self.responseText = new TextDecoder().decode(arr);
        self.response = self.responseType === 'arraybuffer' ? arr.buffer
          : self.responseType === 'json' ? JSON.parse(self.responseText)
          : self.responseText;
      } else {
        self.status = 0;
      }
      if (self.onreadystatechange) try { self.onreadystatechange(); } catch (_) {}
      fire(self._hit ? 'load' : 'error');
      fire('loadend');
    }, 0);
  };
  var RealXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = AmberXHR;

  // SPA routers call history.pushState/replaceState with resolved URLs, which
  // throws on a file:// (null-origin) page — and a thrown pushState can
  // cascade into the router hard-navigating away from the archive. Make it
  // succeed same-document instead: retry with the URL as a fragment (always
  // legal), then with no URL at all.
  ['pushState', 'replaceState'].forEach(function (fn) {
    var orig = history[fn].bind(history);
    history[fn] = function (state, title, url) {
      try { return orig(state, title, url); } catch (_) {
        try { return orig(state, title, '#' + String(url == null ? '' : url)); } catch (_) {
          try { return orig(state, title); } catch (_) { /* drop */ }
        }
      }
    };
  });

  if (navigator.sendBeacon) navigator.sendBeacon = function () { return true; };
  window.WebSocket = function () {
    var self = this;
    setTimeout(function () { if (self.onerror) self.onerror({ type: 'error' }); }, 0);
    this.send = function () {}; this.close = function () {};
    this.addEventListener = function () {}; this.removeEventListener = function () {};
  };

  // -- runtime-constructed asset URLs --------------------------------------
  // App code sets video.src = "/films/x.mp4" etc. against the ORIGINAL origin;
  // remap those to the localised copies via the amber-asset-map JSON (read
  // lazily — it's injected after this shim, in a later pipeline pass).
  var assetMap = null;
  var getAssetMap = function () {
    if (assetMap) return assetMap;
    var el = document.getElementById('amber-asset-map');
    // Never cache a miss: a <head> script that loads something before the
    // map element is parsed must not pin every later lookup to {}.
    if (!el) return {};
    assetMap = JSON.parse(el.textContent);
    return assetMap;
  };
  // "@dom:<id>:<where>" entries: the payload already sits in the document, so
  // the map only says where — an element's attribute, a <style>'s text, or the
  // nth data: URI inside one. Collected once when the body has been parsed;
  // until then looked up live, and a load that comes before its payload has
  // been parsed is replayed afterwards.
  var refEls = {}, refVals = {}, parsed = false, pending = false, later = [];
  var refEl = function (id) {
    if (!refEls[id] && typeof document.querySelector === 'function') {
      refEls[id] = document.querySelector('[data-amber-id="' + id + '"]');
    }
    return refEls[id];
  };
  var resolveRef = function (v) {
    if (typeof v !== 'string' || v.slice(0, 5) !== '@dom:') return v;
    if (refVals[v]) return refVals[v];
    var bits = v.split(':');
    var el = refEl(bits[1]);
    if (!el) { if (!parsed) pending = true; return 'data:,'; }
    var out = null;
    if (bits[2] === 'css') {
      out = URL.createObjectURL(new Blob([el.textContent], { type: 'text/css' }));
    } else if (bits[2] === 'url') {
      var text = el.textContent, at = -1;
      for (var n = 0; n <= Number(bits[3]); n++) {
        at = text.indexOf('url(data:', at + 1);
        if (at === -1) break;
      }
      if (at !== -1) out = text.slice(at + 4, text.indexOf(')', at));
    } else {
      out = el.getAttribute(bits[2]);
    }
    if (!out) return 'data:,';
    return (refVals[v] = out);
  };
  var markParsed = function () {
    if (parsed) return;
    var m = getAssetMap();
    for (var k in m) {
      var v = m[k];
      if (typeof v !== 'string' || v.slice(0, 5) !== '@dom:') continue;
      // Attributes are read now, before app code swaps them; <style> elements
      // are only held on to, since their text is extracted when needed.
      if (/:(src|poster)$/.test(v)) resolveRef(v);
      else refEl(v.split(':')[1]);
    }
    parsed = true;
    var todo = later;
    later = [];
    todo.forEach(function (redo) { try { redo(); } catch (_) {} });
  };
  window.__amberParsed = function () { delete window.__amberParsed; markParsed(); };
  if (document.addEventListener) document.addEventListener('DOMContentLoaded', markParsed);
  // Run map(v); if it needed a payload that isn't parsed yet, schedule redo —
  // skipped when the app has set something else in the meantime.
  var mapOrDefer = function (map, v, current, redo) {
    pending = false;
    var out = map(v);
    if (pending) {
      pending = false;
      later.push(function () { if (String(current()).indexOf('data:,') !== -1) redo(); });
    }
    return out;
  };
  var byBasename = null;
  // Fail closed: an empty data: URI. A kept script that constructs a URL the
  // recording doesn't cover must load NOTHING — not reach out to the live web.
  var BLOCKED = 'data:,';
  var queryOf = function (u) {
    var out = {}, i = u.indexOf('?');
    if (i !== -1) u.slice(i + 1).split('&').forEach(function (p) {
      var e = p.indexOf('=');
      if (e > 0) out[p.slice(0, e)] = p.slice(e + 1);
    });
    return out;
  };
  var mapAsset = function (v) {
    // Next.js and others hand script.src a TrustedScriptURL object.
    if (window.TrustedScriptURL && v instanceof TrustedScriptURL) v = String(v);
    if (typeof v !== 'string' || !v || /^(data:|blob:|file:|#|assets\\/)/.test(v)) return v;
    var m = getAssetMap();
    var abs = normalize(v);
    if (m[abs]) return resolveRef(m[abs]);
    var q = stripQ(abs);
    // Same path, different query: usually a cache-buster, so any recording
    // will do — but prefer the one sharing most parameters, and never cross
    // images on a resizing endpoint, where ?url= IS the identity
    // (/_next/image?url=/a.png&w=640 is not /_next/image?url=/b.png&w=640).
    var params = queryOf(abs), same = null, shared = -1;
    for (var k in m) {
      if (stripQ(k) !== q) continue;
      var have0 = queryOf(k), hits = 0;
      if ((params.url || have0.url) && params.url !== have0.url) continue;
      for (var pk in params) { if (have0[pk] === params[pk]) hits++; }
      if (hits > shared) { shared = hits; same = k; }
    }
    if (same) return resolveRef(m[same]);
    if (params.url) return /^https?:/i.test(abs) ? BLOCKED : v;
    // Nearest-variant fallback: responsive variants pick a size bucket from the
    // viewport (/films/x/768/f_1.webp vs the recorded /1536/). Same filename,
    // most shared path segments wins.
    if (!byBasename) {
      byBasename = {};
      for (var k2 in m) {
        var b2 = stripQ(k2).split('/').pop();
        (byBasename[b2] = byBasename[b2] || []).push(k2);
      }
    }
    var want = q.split('/');
    var cands = byBasename[want[want.length - 1]] || [];
    var best = null, bestScore = -1;
    for (var i = 0; i < cands.length; i++) {
      var have = stripQ(cands[i]).split('/');
      var score = 0;
      for (var j = 0; j < want.length; j++) { if (have.indexOf(want[j]) !== -1) score++; }
      if (score > bestScore) { bestScore = score; best = cands[i]; }
    }
    if (best) return resolveRef(m[best]);
    // No recorded equivalent. Block http(s) loads outright; leave everything
    // else (relative oddities) to fail against the local filesystem.
    return /^https?:/i.test(abs) ? BLOCKED : v;
  };
  // srcset: keep the candidates that were recorded. The browser picks one by
  // itself, so a candidate left pointing at the live path is a broken image on
  // any screen that prefers it.
  var mapSrcset = function (v) {
    if (typeof v !== 'string' || !v.trim()) return v;
    var m = getAssetMap(), exact = [], near = null;
    v.trim().split(/,\\s+/).forEach(function (part) {
      var bits = part.trim().split(/\\s+/);
      if (!bits[0]) return;
      var local = /^(data:|blob:|assets\\/)/.test(bits[0]);
      var out = local ? bits[0] : mapAsset(bits[0]);
      var cand = [out].concat(bits.slice(1)).join(' ');
      if (local || m[normalize(bits[0])]) exact.push(cand);
      else if (!near && out !== BLOCKED && out !== bits[0]) near = cand;
    });
    return exact.length ? exact.join(', ') : near || '';
  };
  var patchProp = function (proto, prop, map) {
    var d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set) return;
    map = map || mapAsset;
    Object.defineProperty(proto, prop, {
      get: d.get,
      set: function (v) {
        var self = this;
        d.set.call(self, mapOrDefer(map, v, function () { return d.get.call(self); }, function () { d.set.call(self, map(v)); }));
      },
      configurable: true,
    });
  };
  if (window.HTMLImageElement) patchProp(HTMLImageElement.prototype, 'src');
  if (window.HTMLImageElement) patchProp(HTMLImageElement.prototype, 'srcset', mapSrcset);
  if (window.HTMLSourceElement) patchProp(HTMLSourceElement.prototype, 'srcset', mapSrcset);
  if (window.HTMLMediaElement) patchProp(HTMLMediaElement.prototype, 'src');
  if (window.HTMLSourceElement) patchProp(HTMLSourceElement.prototype, 'src');
  if (window.HTMLVideoElement) patchProp(HTMLVideoElement.prototype, 'poster');
  if (window.HTMLLinkElement) patchProp(HTMLLinkElement.prototype, 'href');
  if (window.HTMLScriptElement) patchProp(HTMLScriptElement.prototype, 'src');

  // Inline styles set at runtime: jQuery-era carousels swap card art with
  // el.style.background = 'url(/img/x.png) …' (evernote.com, 2010). Those
  // paths are root-relative, so on file:// they resolve to the filesystem
  // root. Remap every url() in a style value through the asset map.
  var mapCss = function (v) {
    if (typeof v !== 'string' || v.indexOf('url(') === -1) return v;
    return v.replace(/url\\(\\s*(['"]?)([^'")\\s]+)\\1\\s*\\)/g, function (_, q, u) {
      return 'url(' + q + mapAsset(u) + q + ')';
    });
  };
  var styleProto = window.CSS2Properties ? CSS2Properties.prototype
    : window.CSSStyleDeclaration ? CSSStyleDeclaration.prototype : null;
  if (styleProto) {
    var origSetProperty = styleProto.setProperty;
    if (typeof origSetProperty === 'function') {
      styleProto.setProperty = function (name, value, priority) {
        var self = this;
        var out = mapOrDefer(mapCss, value, function () { return self.getPropertyValue(name); },
          function () { origSetProperty.call(self, name, mapCss(value), priority); });
        return origSetProperty.call(self, name, out, priority);
      };
    }
    ['cssText', 'background', 'backgroundImage', 'borderImage', 'borderImageSource',
     'listStyle', 'listStyleImage', 'maskImage', 'content', 'cursor'].forEach(function (p) {
      if (Object.getOwnPropertyDescriptor(styleProto, p)) return patchProp(styleProto, p, mapCss);
      // Chromium serves the camelCase properties through a named-property
      // interceptor rather than prototype accessors; an accessor defined on
      // the prototype takes precedence over it.
      var kebab = p.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); });
      Object.defineProperty(styleProto, p, {
        get: function () { return this.getPropertyValue(kebab); },
        set: function (v) { this.setProperty(kebab, v); },
        configurable: true,
      });
    });
  }

  var origSetAttr = Element.prototype.setAttribute;
  var origSetAttrNS = Element.prototype.setAttributeNS;

  // SVG sprites: <use href="/icons.svg#name"> pulls one symbol out of an
  // external SVG document. Chrome refuses data: URLs there (and cross-origin
  // file:// ones), so the archived sprite is parsed once, its contents are
  // inlined into a hidden <svg>, and the reference becomes a local #name
  // (butterfly.so/pond draws its headline type this way).
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var XLINK_NS = 'http://www.w3.org/1999/xlink';
  var SVG_IMAGE = /^(IMAGE|FEIMAGE)$/;
  var sprites = {};
  var spriteText = function (v) {
    if (/^data:/i.test(v)) {
      var comma = v.indexOf(',');
      var meta = v.slice(5, comma), body = v.slice(comma + 1);
      try { return /;base64/i.test(meta) ? new TextDecoder().decode(bytes(body)) : decodeURIComponent(body); } catch (_) { return null; }
    }
    try {
      var x = new RealXHR();
      x.open('GET', v, false);
      x.send();
      return x.status === 200 || x.status === 0 ? x.responseText : null;
    } catch (_) { return null; }
  };
  // Holders amber inlined at build time carry data-src; reuse them rather
  // than inlining the same sprite twice.
  var findHolder = function (abs) {
    if (typeof document.querySelectorAll !== 'function') return null;
    var hs = document.querySelectorAll('svg[data-amber="sprite"]');
    for (var i = 0; i < hs.length; i++) if (hs[i].getAttribute('data-src') === abs) return hs[i];
    return null;
  };
  var inlineSprite = function (url) {
    var i = url.indexOf('#');
    if (i <= 0) return null;
    var frag = url.slice(i);
    var abs = normalize(url.slice(0, i));
    if (!sprites[abs]) sprites[abs] = findHolder(abs);
    if (!sprites[abs]) {
      var m = getAssetMap();
      var v = m[abs];
      if (!v) { var q = stripQ(abs); for (var k in m) { if (stripQ(k) === q) { v = m[k]; break; } } }
      var text = v && spriteText(resolveRef(v));
      if (text && typeof DOMParser === 'function') {
        try {
          var src = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
          if (src && String(src.nodeName).toLowerCase() === 'svg') {
            var holder = document.createElementNS(SVG_NS, 'svg');
            origSetAttr.call(holder, 'aria-hidden', 'true');
            origSetAttr.call(holder, 'data-amber', 'sprite');
            origSetAttr.call(holder, 'data-src', abs);
            origSetAttr.call(holder, 'style', 'position:absolute;width:0;height:0;overflow:hidden');
            var kids = src.childNodes;
            for (var j = 0; j < kids.length; j++) holder.appendChild(document.importNode(kids[j], true));
            sprites[abs] = holder;
          }
        } catch (_) { /* unparseable — leave the reference alone */ }
      }
    }
    var h = sprites[abs];
    if (!h) return null;
    // Frameworks that re-render <body> (React recovering from a hydration
    // mismatch) drop nodes they don't own; put the sprite back.
    if (!h.isConnected) (document.body || document.documentElement).appendChild(h);
    return frag;
  };

  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    var tag = (this.tagName || '').toUpperCase();
    if (tag === 'USE' && (n === 'href' || n === 'xlink:href') && typeof value === 'string') {
      var local = inlineSprite(value);
      if (local) return origSetAttr.call(this, name, local);
    }
    // src/poster are always loads. href is only a LOAD on <link>/<use>/<image> —
    // remapping (and fail-closing) an <a href> would destroy normal links.
    var isLoad = n === 'src' || n === 'poster' ||
      ((n === 'href' || n === 'xlink:href') && (tag === 'LINK' || tag === 'USE' || SVG_IMAGE.test(tag)));
    var map = isLoad && (typeof value === 'string' || (window.TrustedScriptURL && value instanceof TrustedScriptURL)) ? mapAsset
      : n === 'style' ? mapCss
      : (n === 'srcset' || n === 'imagesrcset') && typeof value === 'string' ? mapSrcset : null;
    if (map) {
      var self = this, raw = value;
      value = mapOrDefer(map, raw, function () { return self.getAttribute(name); },
        function () { origSetAttr.call(self, name, map(raw)); });
    }
    return origSetAttr.call(this, name, value);
  };
  if (origSetAttrNS) {
    Element.prototype.setAttributeNS = function (ns, name, value) {
      var n = String(name).toLowerCase().replace(/^xlink:/, '');
      if (n === 'href' && (this.tagName || '').toUpperCase() === 'USE' && typeof value === 'string') {
        var local = inlineSprite(value);
        if (local) return origSetAttrNS.call(this, ns, name, local);
      }
      if (n === 'href' && SVG_IMAGE.test((this.tagName || '').toUpperCase()) && typeof value === 'string') {
        var self = this, raw = value;
        value = mapOrDefer(mapAsset, raw, function () { return self.getAttribute(name); },
          function () { origSetAttrNS.call(self, ns, name, mapAsset(raw)); });
      }
      return origSetAttrNS.call(this, ns, name, value);
    };
  }
  // Server-rendered <use> elements never pass through setAttribute.
  var fixUses = function () {
    if (typeof document.querySelectorAll !== 'function') return;
    var uses = document.querySelectorAll('use');
    for (var i = 0; i < uses.length; i++) {
      var u = uses[i];
      var h = u.getAttribute('href'), ns = false;
      if (!h && u.getAttributeNS) { h = u.getAttributeNS(XLINK_NS, 'href'); ns = true; }
      if (!h || h.charAt(0) === '#') continue;
      var local = inlineSprite(h);
      if (!local) continue;
      if (ns) origSetAttrNS.call(u, XLINK_NS, 'xlink:href', local);
      else origSetAttr.call(u, 'href', local);
    }
  };
  if (document.readyState === 'loading' && document.addEventListener) document.addEventListener('DOMContentLoaded', fixUses);
  else { try { fixUses(); } catch (_) { /* no DOM yet */ } }

  // document.write('<script src="http://…/lib.js">') was how 2010 loaded CDN
  // libraries and analytics. The parser fetches those straight from the
  // network, bypassing every patch above — so rewrite the written markup's
  // loads through the asset map (unrecorded ones fail closed like the rest).
  // <a href> is not a load and is left alone.
  var WRITTEN_LOAD = /(<(?:script|img|source|video|audio|embed|link)\\b[^>]*?\\s(?:src|href)\\s*=\\s*)(["']?)([^"'\\s>]+)\\2/gi;
  var mapMarkup = function (s) {
    return String(s).replace(WRITTEN_LOAD, function (_, pre, q, u) {
      return pre + q + mapAsset(u.replace(/&amp;/g, '&')) + q;
    });
  };
  // Inlined scripts have no src, but bundler runtimes read it off
  // document.currentScript two ways, and a real element answers each
  // differently: getAttribute('src') is the attribute AS WRITTEN (Turbopack
  // keys chunks by it — root-relative for same-origin chunks, absolute for
  // CDN ones) and .src is the resolved absolute URL (Next's getAssetPrefix
  // does new URL(src)). Runtime-injected chunks whose src the patches above
  // mapped to a local/data: value are recognised by reverse lookup.
  var reverseMap = null;
  var originalOf = function (mapped) {
    if (!reverseMap) {
      reverseMap = {};
      var m = getAssetMap();
      for (var k in m) reverseMap[m[k]] = k;
    }
    return reverseMap[mapped] || null;
  };
  var asWritten = function (orig) {
    try {
      var u = new URL(orig), b = new URL(DATA.base);
      return u.origin === b.origin ? u.pathname + u.search : orig;
    } catch (_) { return orig; }
  };
  var csDesc = window.Document && Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript');
  if (csDesc && csDesc.get && typeof Proxy === 'function') {
    Object.defineProperty(Document.prototype, 'currentScript', {
      configurable: true,
      get: function () {
        var s = csDesc.get.call(this);
        if (!s) return s;
        var attr = s.getAttribute('src');
        var orig = attr ? originalOf(attr) : s.getAttribute('data-amber-src');
        if (!orig) return s;
        var written = asWritten(orig);
        return new Proxy(s, {
          get: function (t, p) {
            if (p === 'src') return orig;
            if (p === 'getAttribute') return function (n) { return String(n).toLowerCase() === 'src' ? written : t.getAttribute(n); };
            var v = t[p];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
      },
    });
  }

  ['write', 'writeln'].forEach(function (fn) {
    var orig = document[fn];
    if (typeof orig !== 'function') return;
    document[fn] = function () {
      return orig.call(document, mapMarkup(Array.prototype.join.call(arguments, '')));
    };
  });
})();`;
