/**
 * Playwright capture backend: render a page in headless Chromium so JavaScript,
 * lazy-loaded images, and client-rendered content are all present before we
 * capture. While the browser loads the page it already fetches every asset, so
 * we snapshot those response bodies and hand them to the capturer — no second
 * download, and we get assets that a plain HTTP fetch couldn't (JS-injected,
 * cookie-gated, etc.).
 */

import { pathToFileURL } from "node:url";
import { AmberError, WaybackRefusedError } from "./errors.js";
import { decodeHtml } from "./charset.js";

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export interface RenderedResource {
  contentType: string;
  body: Buffer;
  /**
   * Playwright's request.resourceType() — "script", "xhr", "fetch",
   * "stylesheet", … Lets keep-js mode tell app code and runtime data apart.
   * Absent for resources that arrived without one (extension captures).
   */
  resourceType?: string;
}

export interface RenderResult {
  html: string;
  finalUrl: string;
  baseUrl: string;
  /** url (without fragment) -> bytes the browser already downloaded (2xx only). */
  resources: Map<string, RenderedResource>;
  /** Viewport JPEG taken after the page settled — the library index thumbnail. */
  thumbnail?: Buffer;
}

export interface RenderOptions {
  timeoutMs: number;
  insecureTLS: boolean;
  /**
   * keep-js: seed Math.random with a fixed PRNG before any page script runs.
   * The replay shim seeds identically, so a page that randomises at boot
   * (pick-a-film, A/B variants) makes the same choices offline as it did
   * during the recorded render — otherwise it would request variants the
   * recording never captured.
   */
  deterministicRandom?: boolean;
  /**
   * Answer every network request the page makes from this function instead
   * of the network (the Wayback keep-js path: the browser navigates to the
   * ORIGINAL url and each request is served from the archive at a timestamp,
   * so the page's own JS runs against its own era's assets and every recorded
   * URL stays in the original URL space). Return null to block the request.
   */
  fulfill?: (url: string, resourceType: string) => Promise<FulfilledResponse | null>;
  /**
   * Rewrite the main document's HTML before the browser parses it (keep-js:
   * strip tracker scripts so the render runs exactly the code the archive
   * will replay — a tracker that consumed Math.random during the render
   * would otherwise shift every seeded choice made after it). Top-level
   * navigation only; the result is served as UTF-8.
   */
  transformDocument?: (html: string) => string;
}

export interface FulfilledResponse {
  status: number;
  contentType: string;
  body: Buffer;
}

/** Mulberry32 over a fixed seed — tiny, and identical in render + shim. */
export const SEEDED_RANDOM_SNIPPET = `(function () {
  var s = 0xA3C59AC3;
  Math.random = function () {
    s = (s + 0x6D2B79F5) | 0;
    var t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();`;

/**
 * Scroll the page to trigger lazy-loaded images/content, then return to top.
 * keep-js uses a denser sweep (smaller steps): scroll-scrubbed sites request
 * assets per scroll band, and each band the sweep skips is an asset the
 * offline replay won't have.
 */
async function autoScroll(page: import("playwright").Page, dense = false): Promise<void> {
  // Real wheel input, not window.scrollBy: smooth-scroll libraries (Lenis and
  // kin) own the scroll position and snap programmatic scrolls straight back,
  // so on those pages a scripted sweep never leaves the first screens and
  // nothing below the fold — lazy chunks, a prefooter scene — ever loads.
  // Wheel events go through the library like a user's would.
  const { step, interval, dwell } = dense ? { step: 250, interval: 60, dwell: 300 } : { step: 600, interval: 80, dwell: 0 };
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const position = () =>
    page.evaluate(() => {
      const w = globalThis as unknown as { scrollY: number; innerHeight: number; document: { documentElement: { scrollHeight: number } } };
      return { y: w.scrollY, viewport: w.innerHeight, height: w.document.documentElement.scrollHeight };
    });
  const vp = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.mouse.move(vp.width / 2, vp.height / 2);

  let sinceDwell = 0;
  let stalled = 0;
  let last = -1;
  for (let i = 0; i < 2000; i++) {
    await page.mouse.wheel(0, step);
    await sleep(interval);
    sinceDwell += step;
    // keep-js: pause once per viewport so IntersectionObserver-gated sections
    // fire and start their loads while still on screen.
    if (dwell && sinceDwell >= vp.height) {
      sinceDwell = 0;
      await sleep(dwell);
    }
    const { y, viewport, height } = await position();
    if (y + viewport >= height - 2) break;
    // Smooth-scroll easing lags the wheel; only give up after it stops moving.
    stalled = y <= last ? stalled + 1 : 0;
    last = y;
    if (stalled >= 8) break;
  }
  // Hold the bottom: whatever the last section kicked off (a lazily loaded
  // scene fetching its textures) needs the section to still be in view.
  if (dwell) await sleep(dwell * 4);

  for (let i = 0; i < 400; i++) {
    await page.mouse.wheel(0, -4000);
    await sleep(interval);
    if ((await position()).y <= 0) break;
  }
  await page.evaluate(() => (globalThis as unknown as { scrollTo: (x: number, y: number) => void }).scrollTo(0, 0));
}

/**
 * Load Playwright, which is an optional peer dependency: static-only installs
 * skip its ~300 MB of browser + driver entirely. Missing module → an error that
 * says how to opt in.
 */
async function loadChromium(): Promise<typeof import("playwright").chromium> {
  try {
    return (await import("playwright")).chromium;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw err;
    throw new AmberError(
      "this page needs a headless-browser render, but Playwright isn't installed.\n" +
        "  Install it:  npm install -g playwright && playwright install chromium\n" +
        "  Or force a browserless capture with --static",
    );
  }
}

export async function renderPage(url: string, opts: RenderOptions): Promise<RenderResult> {
  // Imported lazily so consumers that never render (e.g. a server doing only
  // static fetches) don't load Playwright at startup.
  const chromium = await loadChromium();
  const browser = await chromium.launch();
  let refused: WaybackRefusedError | undefined;
  try {
    const context = await browser.newContext({
      userAgent: USER_AGENT,
      ignoreHTTPSErrors: opts.insecureTLS,
    });
    const page = await context.newPage();
    if (opts.deterministicRandom) await page.addInitScript(SEEDED_RANDOM_SNIPPET);
    const transform = opts.transformDocument;
    const isMainDocument = (req: import("playwright").Request) =>
      req.resourceType() === "document" && req.frame() === page.mainFrame();
    const transformed = (body: Buffer, contentType: string | undefined) => ({
      body: Buffer.from(transform!(decodeHtml(body, contentType)), "utf8"),
      contentType: "text/html; charset=utf-8",
    });
    if (opts.fulfill) {
      const fulfill = opts.fulfill;
      await page.route("**/*", async (route) => {
        const req = route.request();
        try {
          let r = await fulfill(req.url(), req.resourceType());
          if (!r) return await route.abort("blockedbyclient");
          if (transform && isMainDocument(req) && r.status >= 200 && r.status < 300) {
            r = { ...r, ...transformed(r.body, r.contentType) };
          }
          await route.fulfill({ status: r.status, headers: { "content-type": r.contentType }, body: r.body });
        } catch (err) {
          if (err instanceof WaybackRefusedError && !refused) {
            refused = err;
            await browser.close().catch(() => {}); // fails the render now, not at its timeout
            return;
          }
          await route.abort("failed").catch(() => {});
        }
      });
    } else if (transform) {
      await page.route("**/*", async (route) => {
        const req = route.request();
        if (!isMainDocument(req)) return await route.continue();
        try {
          // Redirects are left to the browser so the page's URL — and every
          // relative resolution against it — stays what it would have been.
          const res = await route.fetch({ maxRedirects: 0 });
          const status = res.status();
          if (status < 200 || status >= 300) return await route.fulfill({ response: res });
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers())) {
            if (!/^(content-length|content-encoding|transfer-encoding|content-type)$/i.test(k)) headers[k] = v;
          }
          const doc = transformed(await res.body(), res.headers()["content-type"]);
          await route.fulfill({ status, headers: { ...headers, "content-type": doc.contentType }, body: doc.body });
        } catch {
          await route.continue().catch(() => {});
        }
      });
    }

    const resources = new Map<string, RenderedResource>();
    const pending: Promise<void>[] = [];
    page.on("response", (resp) => {
      pending.push(
        (async () => {
          try {
            const req = resp.request();
            if (req.resourceType() === "document") return; // the page HTML, not an asset
            // Only complete, successful bodies. A 404's error page must never
            // be localised as the asset it stood in for — a Wayback miss is a
            // full HTML page, which inlined into a <script> is a syntax error —
            // and a 206 is a range slice, not the file.
            const status = resp.status();
            if (status < 200 || status >= 300 || status === 206) return;
            const ct = resp.headers()["content-type"] ?? "";
            const body = await resp.body();
            resources.set(resp.url().split("#")[0]!, {
              contentType: ct,
              body,
              resourceType: req.resourceType(),
            });
          } catch {
            /* streaming/redirect/opaque responses have no body — skip */
          }
        })(),
      );
    });

    // "load" is the hard requirement; network-idle is best effort. Sites with
    // analytics heartbeats or long-polling never go idle, and failing the
    // whole capture over that (anthropic.com) is worse than a settle window.
    await page.goto(url, { waitUntil: "load", timeout: opts.timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: Math.min(15_000, opts.timeoutMs) }).catch(() => {});
    await autoScroll(page, opts.deterministicRandom).catch(() => {});
    // keep-js recordings need everything the scroll set in motion — lazy
    // chunks and the assets they then request — so give idle real room.
    await page.waitForLoadState("networkidle", { timeout: opts.deterministicRandom ? 20_000 : 5000 }).catch(() => {});
    await Promise.allSettled(pending);

    const html = await page.content();
    const finalUrl = page.url();
    // Thumbnail for the library index: the settled top-of-page viewport. A
    // failure here (crashed renderer, teardown race) must never cost a capture.
    let thumbnail: Buffer | undefined;
    try {
      thumbnail = await page.screenshot({ type: "jpeg", quality: 60 });
    } catch {
      /* no thumbnail — the library shows a blank cell */
    }
    if (refused) throw refused;
    return { html, finalUrl, baseUrl: finalUrl, resources, thumbnail };
  } catch (err) {
    throw refused ?? err;
  } finally {
    await browser.close();
  }
}

/** A piece of laid-out content (a line of text, an image) in page pixels. */
export interface ContentBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Laid out but invisible: opacity 0 or visibility hidden. */
  hidden: boolean;
}

const CELL = 20;

/**
 * How much of a page's laid-out content is invisible, from 0 to 1. Counted over
 * a grid rather than by summing boxes, so a spot that shows anything counts as
 * shown: the faded slides stacked under a carousel's current one, or a closed
 * menu lying over the page, don't add up to a blank page.
 */
export function hiddenShare(boxes: ContentBox[]): number {
  const cells = new Map<string, boolean>();
  for (const b of boxes) {
    for (let cy = Math.floor(b.y / CELL); cy * CELL < b.y + b.h; cy++) {
      for (let cx = Math.floor(b.x / CELL); cx * CELL < b.x + b.w; cx++) {
        const key = `${cx},${cy}`;
        cells.set(key, (cells.get(key) ?? true) && b.hidden);
      }
    }
  }
  // Too little content to judge (a splash page, an error page).
  if (cells.size < 30) return 0;
  let hidden = 0;
  for (const h of cells.values()) if (h) hidden++;
  return hidden / cells.size;
}

// Collects ContentBox[] in the page. display:none has no boxes, so closed
// menus and dialogs never count. Elements a CSS animation is driving are
// taken as visible: an intro fade or a scroll-driven reveal needs no script.
// A string, not a function: tsx adds helpers the page doesn't have.
const CONTENT_BOXES = `(() => {
  const memo = new Map();
  const faded = (el) => {
    if (!el) return false;
    if (memo.has(el)) return memo.get(el);
    const own = Number(getComputedStyle(el).opacity) < 0.05 && el.getAnimations().length === 0;
    const out = own || faded(el.parentElement);
    memo.set(el, out);
    return out;
  };
  const hidden = (el) => faded(el) || (getComputedStyle(el).visibility !== 'visible' && el.getAnimations().length === 0);
  const width = document.documentElement.clientWidth, boxes = [];
  const add = (r, h) => {
    const x = Math.max(0, r.left + scrollX), y = Math.max(0, r.top + scrollY);
    const w = Math.min(width, r.right + scrollX) - x, hh = Math.min(50000, r.bottom + scrollY) - y;
    if (w >= 4 && hh >= 4) boxes.push({ x, y, w, h: hh, hidden: h });
  };
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walk.nextNode()) {
    const t = walk.currentNode;
    if (!t.data.trim() || !t.parentElement) continue;
    range.selectNodeContents(t);
    const rects = range.getClientRects();
    if (!rects.length) continue;
    const h = hidden(t.parentElement);
    for (const r of rects) add(r, h);
  }
  for (const el of document.querySelectorAll('img, video, picture, canvas, svg')) add(el.getBoundingClientRect(), hidden(el));
  return boxes;
})()`;

/**
 * Look at an already-built static archive the way a reader will: a screenshot
 * of its index.html (the library thumbnail for captures that never opened a
 * browser) and how much of its content is invisible. Null when Playwright
 * isn't installed or the render fails — the library index then shows no
 * preview, and nothing is concluded about the page.
 */
export async function inspectArchive(
  indexPath: string,
  timeoutMs = 20000,
): Promise<{ thumbnail: Buffer; hiddenShare: number } | null> {
  let chromium: typeof import("playwright").chromium;
  try {
    chromium = (await import("playwright")).chromium;
  } catch {
    return null;
  }
  let browser: import("playwright").Browser | null = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(pathToFileURL(indexPath).href, { waitUntil: "load", timeout: timeoutMs });
    await page.waitForTimeout(500); // let fonts/first paint settle
    const thumbnail = await page.screenshot({ type: "jpeg", quality: 60 });
    const boxes = (await page.evaluate(CONTENT_BOXES)) as ContentBox[];
    return { thumbnail, hiddenShare: hiddenShare(boxes) };
  } catch {
    return null;
  } finally {
    await browser?.close().catch(() => {});
  }
}
