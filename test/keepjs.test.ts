/**
 * Deterministic tests for keep-js mode: script classification,
 * module flattening (esbuild over the recorded-resources virtual filesystem —
 * local binary, no network), shim/data injection, and the runtime-asset map.
 * Everything is fed from an in-memory resources map, so no request is ever
 * made; a sequence group is kept below the fill threshold for the same reason.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cheerio from "cheerio";
import { applyKeepJs, finalizeKeepJsDelivery, injectRuntimeAssets, keepJsContentHash, stripTrackers, type KeepJsReport } from "../src/keepjs.js";
import type { RenderedResource } from "../src/render.js";

const PAGE = "https://example.com/post/";

function res(body: string, contentType = "application/javascript", resourceType = "script"): RenderedResource {
  return { contentType, body: Buffer.from(body), resourceType };
}

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "amber-keepjs-"));
}

function emptyReport(): KeepJsReport {
  return {
    trackersRemoved: 0, modulesBundled: 0, inlineModulesBundled: 0, classicKept: 0,
    chunksFetched: 0, replayEntries: 0, runtimeAssets: 0, sequenceFilled: 0,
    singleFile: false, inlinedBytes: 0, bundleBytes: 0, warnings: [],
  };
}

const HTML = `<html><head>
  <title>t</title>
  <script type="application/ld+json">{"@type":"Organization"}</script>
  <script src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
  <script>window.dataLayer = window.dataLayer || [];</script>
  <script>document.write("<scr"+"ipt src='http://www.google-analytics.com/ga.js'></scr"+"ipt>");</script>
  <script>try { var t = _gat._getTracker("UA-1"); t._trackPageview(); } catch (e) {}</script>
  <script src="http://static.tellapart.com/crumb.js"></script>
  <iframe src="https://a.example.com/isolated-segment.html?v=1"></iframe>
  <script type="module" src="/assets/app.js"></script>
  <script>window.classicKept = true;</script>
</head><body><p>hi</p></body></html>`;

test("applyKeepJs removes trackers, keeps classic, flattens modules, injects shim", async () => {
  const root = tmpdir();
  const $ = cheerio.load(HTML);
  const resources = new Map<string, RenderedResource>([
    ["https://example.com/assets/app.js", res(`import { x } from "./dep.js"; window.APP = x;`)],
    ["https://example.com/assets/dep.js", res(`export const x = 42;`)],
  ]);

  const report = await applyKeepJs($, { pageUrl: PAGE, resources, rootDir: root });

  assert.equal(report.trackersRemoved, 6); // gtm src + dataLayer inline + 2000s-era GA (write + _gat) + tellapart + segment iframe
  assert.equal(report.modulesBundled, 1);
  assert.equal(report.classicKept, 1);
  assert.equal(report.warnings.length, 0);

  // Original module tag is gone; a local classic bundle took its place.
  assert.equal($('script[src="/assets/app.js"]').length, 0);
  const bundleTag = $('script[data-amber="bundle"]');
  assert.equal(bundleTag.length, 1);
  const rel = bundleTag.attr("src")!;
  assert.match(rel, /^assets\/static\/app-bundle-[0-9a-f]{8}\.js$/);
  const bundled = fs.readFileSync(path.join(root, rel), "utf8");
  assert.match(bundled, /42/); // dep resolved from the virtual fs
  assert.doesNotMatch(bundled, /\bimport\b\s*["']/); // flattened — no module syntax

  // Survivors: ld+json and the classic inline.
  assert.equal($('script[type="application/ld+json"]').length, 1);
  assert.match($.html(), /classicKept/);

  // Shim + replay data sit at the top of head.
  assert.equal($("#amber-replay-data").length, 1);
  assert.equal($('script[data-amber="shim"]').length, 1);
  assert.match($('script[data-amber="shim"]').html()!, /XMLHttpRequest/);

  fs.rmSync(root, { recursive: true, force: true });
});

test("applyKeepJs embeds xhr/fetch responses for replay, escaping </script>", async () => {
  const root = tmpdir();
  const $ = cheerio.load("<html><head></head><body></body></html>");
  const resources = new Map<string, RenderedResource>([
    ["https://example.com/api/data.json", res(`{"html":"</script><b>"}`, "application/json", "fetch")],
    ["https://example.com/img.png", res("png", "image/png", "image")],
  ]);

  const report = await applyKeepJs($, { pageUrl: PAGE, resources, rootDir: root });

  assert.equal(report.replayEntries, 1); // the fetch, not the image
  const data = $("#amber-replay-data").html()!;
  assert.doesNotMatch(data, /<\/script>/i); // must not terminate the element
  const parsed = JSON.parse(data.replace(/\\u003c/g, "<"));
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].url, "https://example.com/api/data.json");

  fs.rmSync(root, { recursive: true, force: true });
});

test("stripTrackers removes tracker scripts from raw HTML before a render, leaving everything else alone", () => {
  const { html, removed } = stripTrackers(HTML);
  assert.equal(removed, 5);
  assert.doesNotMatch(html, /googletagmanager|dataLayer|google-analytics|_gat|tellapart/);
  assert.match(html, /classicKept/);
  assert.match(html, /ld\+json/);
  assert.match(html, /assets\/app\.js/);

  // A page without trackers keeps its exact bytes.
  const clean = "<html><head><script>window.x = 1;</script></head><body><p>hi</p></body></html>";
  assert.deepEqual(stripTrackers(clean), { html: clean, removed: 0 });
});

test("injectRuntimeAssets localises JS-loaded resources and embeds the url map", async () => {
  const $ = cheerio.load("<html><head></head><body></body></html>");
  const resources = new Map<string, RenderedResource>([
    ["https://example.com/films/a.mp4", res("vid", "video/mp4", "media")],
    ["https://example.com/chunk.js", res("js", "application/javascript", "script")], // skipped: bundled already
    ["https://example.com/hero.png", res("png", "image/png", "image")], // already captured below
  ]);
  const ensured: string[] = [];
  const cap = {
    assets: [{ url: "https://example.com/hero.png", localPath: "assets/images/hero-abc.png", ok: true }],
    async ensureAsset(url: string) {
      ensured.push(url);
      const a = { url, localPath: `assets/media/${path.basename(url)}`, ok: true };
      this.assets.push(a);
      return a;
    },
  };
  const report = { ...emptyReport(), modulesBundled: 1 };

  await injectRuntimeAssets($, cap, resources, report);

  assert.deepEqual(ensured, ["https://example.com/films/a.mp4"]); // script + known skipped
  assert.equal(report.runtimeAssets, 1);
  assert.equal(report.sequenceFilled, 0); // below the ≥5 threshold — no probing
  const map = JSON.parse($("#amber-asset-map").html()!.replace(/\\u003c/g, "<"));
  assert.equal(map["https://example.com/films/a.mp4"], "assets/media/a.mp4");
  assert.equal(map["https://example.com/hero.png"], "assets/images/hero-abc.png");
  // First in <head>: a page's own head scripts load things before the shim
  // could read a map that came later.
  assert.equal($("head").children().first().attr("id"), "amber-asset-map");
});

function fakeArchive(): { root: string; $: import("cheerio").CheerioAPI } {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, "assets/images"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets/static"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets/images/pic-abc.png"), Buffer.from("PNG!"));
  fs.writeFileSync(path.join(root, "assets/static/font-abc.woff2"), Buffer.from("WOFF"));
  fs.writeFileSync(path.join(root, "assets/static/site-abc.css"), "body{background:url(font-abc.woff2)}");
  fs.writeFileSync(path.join(root, "assets/static/app-bundle-abc.js"), `console.log("</script>")`);
  const $ = cheerio.load(`<html><head>
    <link rel="stylesheet" href="assets/static/site-abc.css">
    <script type="application/json" id="amber-asset-map">{"https://example.com/pic.png":"assets/images/pic-abc.png","https://example.com/_next/static/chunks/app.js":"assets/static/app-bundle-abc.js"}</script>
  </head><body>
    <img src="assets/images/pic-abc.png" srcset="assets/images/pic-abc.png 2x">
    <script data-amber="bundle" src="assets/static/app-bundle-abc.js"></script>
  </body></html>`);
  return { root, $ };
}

test("finalizeKeepJsDelivery inlines everything into a single file and removes assets/", () => {
  const { root, $ } = fakeArchive();
  const report = emptyReport();

  finalizeKeepJsDelivery($, root, report);

  assert.equal(report.singleFile, true);
  assert.ok(report.inlinedBytes > 0);
  assert.ok(!fs.existsSync(path.join(root, "assets")), "assets/ should be deleted");

  // The DOM holds tokens; the streamed index.html holds the expanded payloads.
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  assert.match(html, new RegExp(`src="data:image/png;base64,${b64("PNG!")}"`));
  assert.match(html, new RegExp(`srcset="data:image/png;base64,${b64("PNG!")} 2x"`));
  // stylesheet became <style>, its url() now a data: font
  assert.doesNotMatch(html, /rel="stylesheet"/);
  assert.match(html, new RegExp(`url\\(data:font/woff2;base64,${b64("WOFF")}\\)`));
  // bundle inlined with </script> escaped
  assert.doesNotMatch(html, /app-bundle-abc\.js/);
  assert.match(html, /console\.log\("<\\\/script>"\)/);
  // …but keeps its provenance for runtimes that read currentScript.src.
  assert.match(html, /<script data-amber="bundle" data-amber-src="https:\/\/example\.com\/_next\/static\/chunks\/app\.js">/);
  // asset map values are data: URIs now
  assert.match(html, new RegExp(`"https://example\\.com/pic\\.png":"data:image/png;base64,${b64("PNG!")}"`));
  assert.doesNotMatch(html, /assets\/images\/pic-abc\.png/);
  assert.doesNotMatch(html, /@@AMBER\[/, "no unexpanded tokens");

  fs.rmSync(root, { recursive: true, force: true });
});

test("finalizeKeepJsDelivery falls back to a launcher when assets exceed the cap", () => {
  const { root, $ } = fakeArchive();
  const report = emptyReport();

  finalizeKeepJsDelivery($, root, report, { capBytes: 1 });

  assert.equal(report.singleFile, false);
  assert.ok(fs.existsSync(path.join(root, "assets/images/pic-abc.png")), "assets stay on disk");
  assert.equal($("img").attr("src"), "assets/images/pic-abc.png", "DOM untouched");
  const launcher = path.join(root, "View archive.command");
  assert.ok(fs.existsSync(launcher));
  assert.ok(fs.statSync(launcher).mode & 0o100, "launcher is executable");
  const launcherSrc = fs.readFileSync(launcher, "utf8");
  assert.match(launcherSrc, /^#!\/bin\/sh/);
  assert.match(launcherSrc, /node -e/);

  fs.rmSync(root, { recursive: true, force: true });
});

test("bundling pins import.meta.url to the ENTRY MODULE's URL, not the page's", async () => {
  const root = tmpdir();
  const $ = cheerio.load(`<html><head>
    <script type="module" src="/assets/app.js"></script>
  </head><body></body></html>`);
  const resources = new Map<string, RenderedResource>([
    // bruno-simon regression: co-located wasm resolved via import.meta.url —
    // against the page URL it loses the /assets/ prefix and 404s.
    ["https://example.com/assets/app.js", res(`window.WASM_URL = new URL("engine_bg.wasm", import.meta.url).href;`)],
  ]);

  const report = await applyKeepJs($, { pageUrl: PAGE, resources, rootDir: root });
  assert.equal(report.modulesBundled, 1);
  const rel = $('script[data-amber="bundle"]').attr("src")!;
  const bundled = fs.readFileSync(path.join(root, rel), "utf8");
  assert.match(bundled, /https:\/\/example\.com\/assets\/app\.js/);
  assert.doesNotMatch(bundled, /import\.meta/);

  fs.rmSync(root, { recursive: true, force: true });
});

test("keepJsContentHash ignores animation churn but tracks text, assets, and code", () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, "assets/images"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets/images/pic-abc.png"), Buffer.from("V1"));
  const page = (rotate: string, text: string) =>
    cheerio.load(`<html><head><style>.x{color:red}</style></head><body>
      <div style="transform: rotate(${rotate}deg)"><p>${text}</p></div>
      <script>var runtimeNoise = ${JSON.stringify(rotate)};</script>
    </body></html>`);
  const assets = ["assets/images/pic-abc.png"];

  const a = keepJsContentHash(page("28.4", "Hello"), root, assets);
  const b = keepJsContentHash(page("26.2", "Hello"), root, assets);
  assert.equal(a, b, "mid-animation attribute + script churn must not change the hash");

  const c = keepJsContentHash(page("28.4", "Hello, edited"), root, assets);
  assert.notEqual(a, c, "visible text changes must change the hash");

  fs.writeFileSync(path.join(root, "assets/images/pic-abc.png"), Buffer.from("V2"));
  const d = keepJsContentHash(page("28.4", "Hello"), root, assets);
  assert.notEqual(a, d, "changed asset bytes at the same path must change the hash");

  fs.rmSync(root, { recursive: true, force: true });
});

test("injectRuntimeAssets fills numeric-sequence gaps via fetch (scroll-scrub frames)", async () => {
  const $ = cheerio.load("<html><head></head><body></body></html>");
  // Frames 2,4,6,8,12 recorded — 10 is the gap the render's scroll skipped.
  const resources = new Map<string, RenderedResource>();
  for (const n of [2, 4, 6, 8, 12]) {
    resources.set(
      `https://example.com/films/hero/f_${String(n).padStart(3, "0")}.webp`,
      res("frame", "image/webp", "image"),
    );
  }
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    fetched.push(String(url));
    return new Response(Buffer.from("filled"), { status: 200, headers: { "content-type": "image/webp" } });
  }) as typeof fetch;

  try {
    const cap = {
      assets: [] as Array<{ url: string; localPath: string; ok: boolean }>,
      async ensureAsset(url: string) {
        const a = { url, localPath: `assets/images/${path.basename(new URL(url).pathname)}`, ok: true };
        this.assets.push(a);
        return a;
      },
    };
    const report = emptyReport();
    await injectRuntimeAssets($, cap, resources, report);

    assert.deepEqual(fetched, ["https://example.com/films/hero/f_010.webp"], "exactly the gap, nothing else");
    assert.equal(report.sequenceFilled, 1);
    assert.equal(report.runtimeAssets, 6); // 5 recorded + 1 filled
    const map = JSON.parse($("#amber-asset-map").html()!.replace(/\\u003c/g, "<"));
    assert.equal(map["https://example.com/films/hero/f_010.webp"], "assets/images/f_010.webp");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("finalizeKeepJsDelivery makes runtime-loaded stylesheets self-contained before inlining them", () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, "assets/static"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets/static/font-abc.woff2"), Buffer.from("WOFF"));
  // butterfly.so/pond regression: Next.js injects this stylesheet at runtime;
  // as a bare data: URI its relative font url() resolved to nothing.
  fs.writeFileSync(path.join(root, "assets/static/late-abc.css"), '@font-face{font-family:x;src:url("font-abc.woff2")format("woff2")}');
  const $ = cheerio.load(`<html><head>
    <script type="application/json" id="amber-asset-map">{"https://example.com/_next/static/chunks/late.css":"assets/static/late-abc.css"}</script>
  </head><body></body></html>`);
  finalizeKeepJsDelivery($, root, emptyReport());

  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const mapped = /"https:\/\/example\.com\/_next\/static\/chunks\/late\.css":"data:text\/css;base64,([A-Za-z0-9+/=]+)"/.exec(html);
  assert.ok(mapped, "stylesheet inlined into the asset map");
  const css = Buffer.from(mapped![1]!, "base64").toString("utf8");
  assert.match(css, new RegExp(`url\\(data:font/woff2;base64,${Buffer.from("WOFF").toString("base64")}\\)`), "its font is inlined too");
  assert.doesNotMatch(css, /font-abc\.woff2/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("applyKeepJs inlines server-rendered SVG sprites and points <use> at the local #id", async () => {
  const root = tmpdir();
  const $ = cheerio.load(`<html><head></head><body>
    <svg><use href="/pond/assets/type.svg#early"></use><use xlink:href="/pond/assets/type.svg#preview"></use></svg>
    <svg><use href="/missing.svg#x"></use><use href="#local"></use></svg>
  </body></html>`);
  const resources = new Map<string, RenderedResource>([
    ["https://example.com/pond/assets/type.svg", res('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><defs><path id="early" d="M0 0h1"/><path id="preview" d="M0 0h2"/></defs></svg>', "image/svg+xml")],
  ]);
  const report = await applyKeepJs($, { pageUrl: PAGE, resources, rootDir: root });

  assert.equal(report.spritesInlined, 2);
  assert.equal($('use[href="#early"]').length, 1);
  // parse5 files xlink:href under its local name.
  assert.equal($('use[href="#preview"]').length, 1);
  const holder = $('svg[data-amber="sprite"]');
  assert.equal(holder.length, 1, "one holder per sprite file");
  assert.equal(holder.attr("data-src"), "https://example.com/pond/assets/type.svg");
  assert.match(holder.html()!, /id="early"/);
  // Unrecorded and already-local references are left alone.
  assert.equal($('use[href="/missing.svg#x"]').length, 1);
  assert.equal($('use[href="#local"]').length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test("finalizeKeepJsDelivery runs inlined deferred scripts after the body, in document order", () => {
  // agora.xyz regression: Next.js defers its chunks and reads #__NEXT_DATA__
  // from the end of <body>; inlined in place they ran first and crashed.
  const root = tmpdir();
  fs.mkdirSync(path.join(root, "assets/static"), { recursive: true });
  for (const n of ["one", "two", "plain", "async", "mod"]) fs.writeFileSync(path.join(root, `assets/static/${n}.js`), `run("${n}")`);
  const $ = cheerio.load(`<html><head>
    <script src="assets/static/one.js" defer></script>
    <script src="assets/static/plain.js"></script>
    <script src="assets/static/async.js" async defer></script>
    <script src="assets/static/two.js" defer nomodule></script>
    <script data-amber="bundle" src="assets/static/mod.js"></script>
  </head><body><div id="app"></div><script id="__NEXT_DATA__" type="application/json">{}</script></body></html>`);
  finalizeKeepJsDelivery($, root, emptyReport());

  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('run("plain")') < at("<body"), "blocking scripts stay put");
  assert.ok(at('run("async")') < at("<body"), "async wins over defer");
  assert.ok(at("__NEXT_DATA__") < at('run("one")'), "deferred scripts see the whole body");
  assert.ok(at('run("one")') < at('run("two")') && at('run("two")') < at('run("mod")'), "document order, then modules");
  assert.match(html, /<script[^>]*nomodule[^>]*>run\("two"\)/, "nomodule survives the move");
  fs.rmSync(root, { recursive: true, force: true });
});

test("finalizeKeepJsDelivery stores a big asset once and points the asset map at it", () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, "assets/images"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets/static"), { recursive: true });
  const big = (c: string) => Buffer.alloc(40 * 1024, c);
  fs.writeFileSync(path.join(root, "assets/images/hero.png"), big("h"));
  fs.writeFileSync(path.join(root, "assets/images/bg.png"), big("b"));
  fs.writeFileSync(path.join(root, "assets/images/lazy.png"), big("z"));
  fs.writeFileSync(path.join(root, "assets/images/icon.png"), "tiny");
  fs.writeFileSync(
    path.join(root, "assets/static/site.css"),
    ".a{background:url(missing.png)}.i{background:url(../images/icon.png)}.b{background:url(../images/bg.png)}",
  );
  const urls = { hero: "images/hero.png", bg: "images/bg.png", lazy: "images/lazy.png", icon: "images/icon.png", css: "static/site.css" };
  const map = Object.fromEntries(Object.entries(urls).map(([k, v]) => [`https://example.com/${k}`, `assets/${v}`]));
  const $ = cheerio.load(`<html><head>
    <script type="application/json" id="amber-asset-map">${JSON.stringify(map)}</script>
    <link rel="stylesheet" href="assets/static/site.css" media="print">
  </head><body><noscript><img src="assets/images/lazy.png"></noscript><img src="assets/images/hero.png"></body></html>`);
  finalizeKeepJsDelivery($, root, emptyReport());

  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const out = JSON.parse(/id="amber-asset-map">([\s\S]*?)<\/script>/.exec(html)![1]!) as Record<string, string>;
  const copies = (c: string) => html.split(big(c).toString("base64")).length - 1;
  assert.equal(copies("h"), 1, "<img> payload stored once");
  assert.equal(copies("b"), 1, "CSS background stored once");
  assert.match(out["https://example.com/hero"]!, /^@dom:\d+:src$/);
  assert.match(out["https://example.com/css"]!, /^@dom:\d+:css$/);
  // bg.png is the second data: URI: missing.png never becomes one.
  assert.match(out["https://example.com/bg"]!, /^@dom:\d+:url:1$/);
  assert.match(out["https://example.com/icon"]!, /^data:image\/png/, "small assets stay in the map");
  assert.match(out["https://example.com/lazy"]!, /^data:image\/png/, "<noscript> is inert text in a browser — not a place to point at");
  assert.match(html, /<style[^>]*media="print"/, "a stylesheet keeps its media query");
  assert.match(html, /__amberParsed\(\)<\/script>/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("injectRuntimeAssets keeps lazily loaded chunks when no bundle contains them, but not trackers", async () => {
  // jimmyhmiller.com regression: webpack loads a chunk, runs it and removes
  // its <script>, so nothing in the final DOM mentions it.
  const $ = cheerio.load("<html><head></head><body></body></html>");
  const resources = new Map<string, RenderedResource>([
    ["https://example.com/_next/static/chunks/6179.js", res("js", "application/javascript", "script")],
    ["https://www.googletagmanager.com/gtag/js?id=G-1", res("js", "application/javascript", "script")],
  ]);
  const cap = {
    assets: [] as Array<{ url: string; localPath: string; ok: boolean }>,
    async ensureAsset(url: string) {
      const a = { url, localPath: "assets/static/6179.js", ok: true };
      this.assets.push(a);
      return a;
    },
  };
  await injectRuntimeAssets($, cap, resources, emptyReport());
  assert.deepEqual(cap.assets.map((a) => a.url), ["https://example.com/_next/static/chunks/6179.js"]);
});
