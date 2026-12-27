/**
 * Does an archive stand on its own? Opens it in Chromium with every request
 * outside the archive blocked, and reports what it asked for: loads from the
 * live web (the archive would change or break when that site does) and files
 * that aren't there. Runs after every capture, and across a whole library with
 * `amber verify`. Never modifies an archive.
 *
 * Each page is opened three ways, because a browser only fetches what it
 * needs: dark-mode images, high-density srcset candidates and phone layouts
 * never show up in a single desktop load. What still goes unseen is anything
 * that loads on hover or click.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { serveArchive } from "./serve.js";

export interface VerifyReport {
  /** True when nothing is requested from the live web and nothing is missing. */
  ok: boolean;
  /** Loads from outside the archive. */
  external: string[];
  /** Files the page or the manifest refers to that aren't in the archive. */
  missing: string[];
  /** Third-party pages in an <iframe>. amber leaves these live on purpose. */
  embeds: string[];
  /** Assets that already failed to download at capture time. Known, not new. */
  notSaved: string[];
  /** Uncaught script errors. Informative only: keep-js pages often recover. */
  scriptErrors: string[];
  /** Set when the page couldn't be opened at all. */
  failure?: string;
  /** False when only the files were checked (no browser available). */
  browser: boolean;
}

export interface SeenRequest {
  url: string;
  /** Playwright's resourceType. */
  type: string;
  /** Requested by an <iframe>'s own navigation. */
  frame: boolean;
  /** HTTP status, for requests inside the archive. */
  status?: number;
}

interface Manifest {
  finalUrl?: string;
  sourceUrl?: string;
  assets?: Array<{ url: string; localPath?: string; ok?: boolean }>;
  /** Failed downloads, as "<url>: <error>". They aren't listed in `assets`. */
  assetErrors?: string[];
  keepJs?: { singleFile?: boolean };
}

function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  } catch {
    return null;
  }
}

/** Assets the manifest says were saved but aren't on disk (a partial copy, a hand-deleted file). */
export function missingFiles(dir: string, manifest: Manifest | null): string[] {
  // A single-file archive holds its assets inside index.html.
  if (!manifest || manifest.keepJs?.singleFile) return [];
  const out = new Set<string>();
  for (const a of manifest.assets ?? []) {
    if (a.ok && a.localPath && !fs.existsSync(path.join(dir, a.localPath))) out.add(a.localPath);
  }
  return [...out];
}

/** Sort what a page requested into problems and things to know about. */
export function judgeRequests(
  requests: SeenRequest[],
  origin: string,
  manifest: Manifest | null,
): Pick<VerifyReport, "external" | "missing" | "embeds" | "notSaved"> {
  const external = new Set<string>();
  const missing = new Set<string>();
  const embeds = new Set<string>();
  const notSaved = new Set<string>();

  // A root-relative reference amber couldn't localise ("/img/a.gif") lands on
  // the archive's own origin, so known failures are matched by path.
  const failedPaths = new Set<string>();
  for (const e of manifest?.assetErrors ?? []) {
    try {
      const u = new URL(/^\S+(?=: )/.exec(e)?.[0] ?? e);
      failedPaths.add(u.pathname + u.search);
    } catch {
      /* not a URL */
    }
  }

  for (const r of requests) {
    if (/^(data|blob|about|chrome-error):/i.test(r.url)) continue; // held in memory, not loaded
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    if (u.origin !== origin) (r.frame ? embeds : external).add(r.url);
    else if ((r.status ?? 200) >= 400) {
      const rel = u.pathname + u.search;
      (failedPaths.has(rel) ? notSaved : missing).add(decode(rel.slice(1)));
    }
  }
  return { external: [...external], missing: [...missing], embeds: [...embeds], notSaved: [...notSaved] };
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const VIEWS = [
  { viewport: { width: 1280, height: 800 }, colorScheme: "light", deviceScaleFactor: 1 },
  { viewport: { width: 1440, height: 900 }, colorScheme: "dark", deviceScaleFactor: 2 },
  { viewport: { width: 390, height: 844 }, colorScheme: "light", deviceScaleFactor: 3 },
] as const;

// Lazy images load only near the viewport, so ask for them outright, then pass
// over the page for whatever else waits on scrolling. A string, not a
// function: tsx adds helpers the page doesn't have.
const LOAD_EVERYTHING = `(async () => {
  for (const el of document.querySelectorAll('[loading=lazy]')) el.loading = 'eager';
  const end = Math.min(document.documentElement.scrollHeight, 30000);
  for (let y = 0; y < end; y += 700) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 25)); }
})()`;

type Browser = import("playwright").Browser;

/** Chromium for verifying, or null when Playwright or its browser isn't installed. */
export async function launchForVerify(): Promise<Browser | null> {
  try {
    return await (await import("playwright")).chromium.launch();
  } catch {
    return null;
  }
}

async function openView(
  browser: Browser,
  url: string,
  view: (typeof VIEWS)[number],
  timeoutMs: number,
): Promise<{ requests: SeenRequest[]; scriptErrors: string[]; failure?: string }> {
  const requests: SeenRequest[] = [];
  const scriptErrors: string[] = [];
  let failure: string | undefined;
  const origin = new URL(url).origin;
  const context = await browser.newContext({ ...view, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (!/^https?:/i.test(req.url()) || new URL(req.url()).origin === origin) return await route.continue();
      requests.push({
        url: req.url(),
        type: req.resourceType(),
        frame: req.isNavigationRequest() && req.frame() !== page.mainFrame(),
      });
      await route.abort();
    });
    page.on("response", (res) => {
      if (res.url().startsWith(origin)) requests.push({ url: res.url(), type: res.request().resourceType(), frame: false, status: res.status() });
    });
    page.on("websocket", (ws) => requests.push({ url: ws.url(), type: "websocket", frame: false }));
    page.on("pageerror", (err) => scriptErrors.push(err.message.split("\n")[0]!.slice(0, 200)));
    await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
    // An app that navigates away mid-scroll tears down the evaluate; what it
    // requested is already recorded.
    await page.evaluate(LOAD_EVERYTHING).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);
  } catch (err) {
    failure = (err instanceof Error ? err.message : String(err)).split("\n")[0];
  } finally {
    await context.close().catch(() => {});
  }
  return { requests, scriptErrors, failure };
}

/** Check one archive folder. With no browser, only its files are checked. */
export async function verifyArchive(dir: string, browser: Browser | null, timeoutMs = 60_000): Promise<VerifyReport> {
  const manifest = readManifest(dir);
  const report: VerifyReport = {
    ok: false,
    external: [],
    missing: missingFiles(dir, manifest),
    embeds: [],
    notSaved: [],
    scriptErrors: [],
    browser: browser !== null,
  };
  if (!fs.existsSync(path.join(dir, "index.html"))) {
    report.failure = "no index.html";
    return report;
  }
  if (browser) {
    // Served, not opened as file://: there a font with a crossorigin attribute
    // is refused though it's right here, and "/img/a.png" means the disk root.
    const { server, url } = await serveArchive(dir);
    try {
      const views = await Promise.all(VIEWS.map((v) => openView(browser, url, v, timeoutMs)));
      const judged = judgeRequests(views.flatMap((v) => v.requests), new URL(url).origin, manifest);
      report.external = judged.external;
      report.missing = [...new Set([...report.missing, ...judged.missing])];
      report.embeds = judged.embeds;
      report.notSaved = judged.notSaved;
      report.scriptErrors = [...new Set(views.flatMap((v) => v.scriptErrors))];
      report.failure = views.find((v) => v.failure)?.failure;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
  report.ok = !report.failure && report.external.length === 0 && report.missing.length === 0;
  return report;
}

/**
 * Every archive under a library root, newest versions and older ones alike, as
 * paths relative to it. Includes folders that are clearly meant to be archives
 * but have lost their page, since those are what a check like this is for.
 */
export function findArchives(outRoot: string): string[] {
  const out: string[] = [];
  const has = (rel: string, name: string) => fs.existsSync(path.join(outRoot, rel, name));
  const dirs = (rel: string): string[] => {
    try {
      return fs
        .readdirSync(path.join(outRoot, rel), { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  };
  for (const slug of dirs("")) {
    if (has(slug, "manifest.json") || has(slug, "assets")) out.push(slug);
    for (const v of dirs(path.join(slug, "versions"))) out.push(path.join(slug, "versions", v));
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The report as lines of text: problems first, then things to know. */
export function describeReport(r: VerifyReport, max = 3): string[] {
  const lines: string[] = [];
  const list = (label: string, items: string[]) => {
    if (!items.length) return;
    lines.push(label);
    for (const i of items.slice(0, max)) lines.push(`  ${i.length > 110 ? `${i.slice(0, 107)}...` : i}`);
    if (items.length > max) lines.push(`  ... and ${items.length - max} more`);
  };
  if (r.failure) lines.push(`couldn't be opened: ${r.failure}`);
  list(`${plural(r.external.length, "load")} from the live web:`, r.external);
  list(`${plural(r.missing.length, "missing file")}:`, r.missing);
  list(`note: ${plural(r.embeds.length, "embed")} still live:`, r.embeds);
  if (r.notSaved.length) lines.push(`note: ${plural(r.notSaved.length, "file")} couldn't be downloaded at capture time`);
  if (r.scriptErrors.length) lines.push(`note: ${plural(r.scriptErrors.length, "script error")}`);
  return lines;
}

/** `amber verify`: check archives and print a line for each. Returns the number with problems. */
export async function verifyLibrary(outRoot: string, targets: Array<{ name: string; dir: string }>): Promise<number> {
  const browser = await launchForVerify();
  if (!browser) console.log("Playwright isn't available, so only files are checked (see `amber doctor`)\n");
  let next = 0;
  let bad = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const t = targets[next++]!;
      const r = await verifyArchive(t.dir, browser);
      if (!r.ok) bad++;
      console.log([`${r.ok ? "✓" : "✗"} ${t.name}`, ...describeReport(r).map((l) => `    ${l}`)].join("\n"));
    }
  };
  try {
    // Each archive already opens three pages at once; two archives at a time
    // keeps a library of large single-file pages within reach of a small Mac.
    await Promise.all([worker(), worker()]);
  } finally {
    await browser?.close().catch(() => {});
  }
  const good = targets.length - bad;
  console.log(`\n${plural(targets.length, "archive")} checked in ${outRoot}: ${good} fine, ${bad} with problems`);
  return bad;
}
