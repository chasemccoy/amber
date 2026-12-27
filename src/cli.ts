/**
 * amber — save a URL as a self-contained, de-junked offline folder.
 * (Installed from npm as `in-amber`; the command is `amber`. In-repo: `pnpm archive`.)
 *
 *   amber https://example.com/post                 # auto capture + Claude if a key is set
 *   amber --no-llm https://example.com/post        # heuristics only
 *   amber --static https://example.com/post        # force static fetch (no browser)
 *   amber --playwright https://example.com/post    # force a headless-Chromium render
 *   amber --plan plan.json https://example.com/post
 *   amber --overwrite https://example.com/post     # replace the latest, keep no history
 *   amber agent https://example.com/post           # Claude cleans interactively (hard pages)
 *   amber verify                                   # check that saved archives stand on their own
 *   amber doctor                                   # check the environment
 *
 * Re-archiving a URL keeps history: the previous capture rotates into
 * `<slug>/versions/<timestamp>/` and the newest stays at `<slug>/`. Identical
 * re-captures are skipped. `--overwrite` replaces the latest in place instead.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { archiveUrl, defaultArchiveDir } from "./pipeline.js";
import { parseWaybackUrl } from "./wayback.js";
import { runDoctor } from "./doctor.js";
import { AmberError } from "./errors.js";

const USAGE =
  "usage: amber [options] <url>\n" +
  "       amber agent [options] <url>\n" +
  "       amber serve [options] <slug-or-path>\n" +
  "       amber index [-o <dir>]\n" +
  "       amber verify [-o <dir>] [<slug-or-path>...]\n" +
  "       amber doctor";

const HELP = `amber — save a web page as a clean, self-contained offline folder

${USAGE}

options:
  -o, --out <dir>    output directory (default ~/Documents/Archives, or $AMBER_ARCHIVE_DIR)
  --static           force a plain HTTP fetch (never boot Chromium)
  --playwright       force a headless-Chromium render
  --no-llm           heuristics only; never call the model
  --plan <file>      replay a saved plan.json instead of asking for judgement
  --model <id>       planning model (default claude-sonnet-4-6, or $AMBER_MODEL)
  --overwrite        replace the latest snapshot in place; keep no history
  --keep-js          force keep-js mode: preserve the page's own JS. Module
                     scripts are flattened into a classic bundle, trackers are
                     still removed, runtime-fetched data is embedded + replayed
                     offline, and the archive collapses into ONE self-contained
                     index.html (assets inlined as data: URIs, so canvas/WebGL
                     work from a double-clicked file). Very large archives keep
                     the folder layout + a double-clickable
                     "View archive.command" instead. Implies --playwright.
                     By default Claude decides per page: when its plan judges
                     that the presentation needs the JS (canvas/WebGL, scroll
                     choreography), amber escalates to keep-js automatically.
  --no-keep-js       never keep JS, even when the plan recommends it
  --at <date>        archive the page as it WAS, via the Wayback Machine:
                     "2009", "2009-06-15", a 14-digit Wayback stamp, or
                     "latest" (the most recent capture — for dead sites).
                     Filed under the original URL and dated by the snapshot,
                     so live and historical captures form one timeline.
                     Passing a web.archive.org URL does the same thing.
                     Combine with --keep-js to run the era's JavaScript: the
                     page renders in Chromium with every request answered
                     from the archive (slow, but the 2010 carousel spins).
  --timeout <ms>     capture timeout (default 45000)
  --insecure-tls     tolerate a trusted MITM proxy (or $AMBER_INSECURE_TLS=1)
  -q, --quiet        suppress progress output
  -h, --help         show this help
  --version          print the version

subcommands:
  agent <url>        Claude cleans the page interactively with tools instead of
                     one planning call — for pages the pipeline gets wrong.
                     Needs a key + Playwright; costs more (amber agent --help)
  serve <slug|path>  serve an archive over http://127.0.0.1 — needed for
                     --keep-js archives of WebGL-heavy sites (file:// blocks
                     canvas/WebGL use of local media; localhost doesn't)
  index              rebuild the browsable library index (index.html at the
                     archive root) — it's also refreshed after every archive
  verify [<slug>...] open saved archives (all of them by default) and report
                     any that load from the live web or have missing files.
                     Changes nothing; exits 1 when something's wrong
  doctor             check the environment: key, Playwright, yt-dlp, ffmpeg

Re-archiving a URL keeps history: the previous capture rotates into
<slug>/versions/<timestamp>/ and the newest stays at <slug>/. Identical
re-captures are skipped. Run \`amber doctor\` to check your setup.`;

const AGENT_HELP = `amber agent — archive a page with Claude working interactively

usage: amber agent [options] <url>

Instead of the pipeline's single planning call, Claude drives real tools in a
loop — outline the DOM, inspect ambiguous elements, remove junk, download and
swap embedded media, finalize. Slower and costlier (many model calls instead of
one), but it can handle pages the one-shot plan mangles. Requires
ANTHROPIC_API_KEY (no heuristic fallback) and Playwright (the page is always
rendered in headless Chromium).

options:
  -o, --out <dir>    output directory (default ~/Documents/Archives, or $AMBER_ARCHIVE_DIR)
  --model <id>       model to use (default claude-sonnet-4-6, or $AMBER_MODEL)
  --overwrite        replace the latest snapshot in place; keep no history
  -h, --help         show this help`;

/** `amber serve <slug|path>` — view an archive over localhost. */
async function runServeCli(args: string[]): Promise<number> {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o", default: defaultArchiveDir() },
        port: { type: "string", default: "0" },
        "no-open": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\nusage: amber serve [options] <slug-or-path>`);
    return 2;
  }
  if (values.help || !positionals[0]) {
    console.log(
      "amber serve — view an archive over http://127.0.0.1 (keeps WebGL/canvas working)\n\n" +
        "usage: amber serve [options] <slug-or-path>\n\n" +
        "options:\n" +
        "  -o, --out <dir>    archive root to resolve slugs against (default ~/Documents/Archives)\n" +
        "  --port <n>         port to bind (default: a free ephemeral port)\n" +
        "  --no-open          don't open the browser automatically",
    );
    return values.help ? 0 : 2;
  }

  const { resolveArchiveDir, serveArchive } = await import("./serve.js");
  const dir = resolveArchiveDir(positionals[0], values.out!);
  const { url } = await serveArchive(dir, Number(values.port));
  console.log(`Serving ${dir}\n  ${url}  (Ctrl-C to stop)`);
  if (!values["no-open"] && process.platform === "darwin") {
    const { spawn } = await import("node:child_process");
    spawn("open", [url], { stdio: "ignore", detached: true }).unref();
  }
  // Keep the process alive until Ctrl-C.
  await new Promise(() => {});
  return 0;
}

/** `amber index` — rebuild the library index at the archive root. */
async function runIndexCli(args: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        out: { type: "string", short: "o", default: defaultArchiveDir() },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\nusage: amber index [-o <dir>]`);
    return 2;
  }
  if (values.help) {
    console.log(
      "amber index — rebuild the browsable library index (index.html at the archive root)\n\n" +
        "usage: amber index [-o <dir>]\n\n" +
        "The index is derived entirely from each archive's manifest.json and is\n" +
        "refreshed automatically after every archive; run this after deleting or\n" +
        "moving archives by hand.",
    );
    return 0;
  }
  const { updateLibraryIndex } = await import("./library.js");
  const n = updateLibraryIndex(values.out!);
  console.log(`Indexed ${n} archive${n === 1 ? "" : "s"} -> ${path.join(values.out!, "index.html")}`);
  return 0;
}

/** `amber verify [<slug|path>...]` — check that archives are self-contained. */
async function runVerifyCli(args: string[]): Promise<number> {
  const usage = "usage: amber verify [-o <dir>] [<slug-or-path>...]";
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o", default: defaultArchiveDir() },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\n${usage}`);
    return 2;
  }
  if (values.help) {
    console.log(
      `amber verify — check that saved archives stand on their own\n\n${usage}\n\n` +
        "Opens each archive in Chromium as a desktop, a dark-mode high-density\n" +
        "display and a phone, with the network blocked, and reports loads from the\n" +
        "live web and missing files. With no arguments it checks every archive under\n" +
        "the root, older versions included. Nothing is modified. Exits 1 when any\n" +
        "archive has a problem. Content that only loads on hover or click isn't seen.",
    );
    return 0;
  }
  const { findArchives, verifyLibrary } = await import("./verify.js");
  const { resolveArchiveDir } = await import("./serve.js");
  const targets = positionals.length
    ? positionals.map((name) => ({ name, dir: resolveArchiveDir(name, values.out!) }))
    : findArchives(values.out!).map((name) => ({ name, dir: path.join(values.out!, name) }));
  if (!targets.length) {
    console.log(`No archives in ${values.out}`);
    return 0;
  }
  return (await verifyLibrary(values.out!, targets)) > 0 ? 1 : 0;
}

/** `amber agent <url>` — the interactive-judgement escalation path. */
async function runAgentCli(args: string[]): Promise<number> {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o", default: defaultArchiveDir() },
        model: { type: "string", default: process.env.AMBER_MODEL || "claude-sonnet-4-6" },
        overwrite: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\nusage: amber agent [options] <url>`);
    return 2;
  }

  if (values.help) {
    console.log(AGENT_HELP);
    return 0;
  }
  const url = positionals[0];
  if (!url) {
    console.error("usage: amber agent [options] <url>\n\nRun \`amber agent --help\` for details.");
    return 2;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AmberError(
      "agent mode needs ANTHROPIC_API_KEY — Claude drives the cleanup interactively, there is no heuristic fallback.\n" +
        "  For a no-key archive, use: amber --no-llm " + url,
    );
  }

  // Lazy import: plain archives never load the agent (or the SDK tool runner).
  const { runAgent } = await import("../agent/agent.js");
  await runAgent(url, values.out!, values.model!, { overwrite: values.overwrite });
  return 0;
}

async function main(): Promise<number> {
  if (process.argv[2] === "doctor") return runDoctor();
  if (process.argv[2] === "agent") return runAgentCli(process.argv.slice(3));
  if (process.argv[2] === "serve") return runServeCli(process.argv.slice(3));
  if (process.argv[2] === "index") return runIndexCli(process.argv.slice(3));
  if (process.argv[2] === "verify") return runVerifyCli(process.argv.slice(3));

  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o", default: defaultArchiveDir() },
        "no-llm": { type: "boolean", default: false },
        static: { type: "boolean", default: false }, // force plain HTTP fetch, never boot Chromium
        playwright: { type: "boolean", default: false }, // force a headless-Chromium render
        plan: { type: "string" },
        model: { type: "string", default: process.env.AMBER_MODEL || "claude-sonnet-4-6" },
        "insecure-tls": { type: "boolean", default: process.env.AMBER_INSECURE_TLS === "1" },
        timeout: { type: "string", default: "45000" },
        overwrite: { type: "boolean", default: false }, // replace latest in place, no history
        "keep-js": { type: "boolean", default: false }, // force runtime preservation on
        "no-keep-js": { type: "boolean", default: false }, // forbid it (default: Claude decides)
        at: { type: "string" }, // historical capture via the Wayback Machine
        quiet: { type: "boolean", short: "q", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\n${USAGE}\n\nRun \`amber --help\` for all options.`);
    return 2;
  }

  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    // package.json sits one level above this file in both layouts: dist/cli.js
    // when installed, src/cli.ts when run from a checkout via tsx.
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
    return 0;
  }

  const url = positionals[0];
  if (!url) {
    console.error(`${USAGE}\n\nRun \`amber --help\` for all options.`);
    return 2;
  }
  if (values.static && values.playwright) {
    console.error("error: --static and --playwright are mutually exclusive");
    return 2;
  }
  if (values.static && values["keep-js"]) {
    console.error("error: --keep-js needs a browser render (it records the page's runtime); drop --static");
    return 2;
  }
  if (values["keep-js"] && values["no-keep-js"]) {
    console.error("error: --keep-js and --no-keep-js are mutually exclusive");
    return 2;
  }
  const historical = values.at !== undefined || parseWaybackUrl(url) !== null;
  if (historical && values.playwright) {
    console.error("error: a Wayback capture is fetched from the archive, not rendered; drop --playwright (use --keep-js to run its JavaScript)");
    return 2;
  }

  const res = await archiveUrl(url, {
    outRoot: values.out!,
    backend: values.static ? "fetch" : values.playwright ? "playwright" : "auto",
    useLLM: !values["no-llm"],
    planPath: values.plan,
    model: values.model!,
    insecureTLS: values["insecure-tls"]!,
    timeoutMs: Number(values.timeout),
    overwrite: values.overwrite,
    keepJs: values["keep-js"] ? true : undefined,
    autoKeepJs: !values["no-keep-js"],
    at: values.at,
    verbose: !values.quiet,
  });

  if (!values.quiet) {
    if (!res.changed) {
      console.log(`\nUnchanged since the last archive — kept: ${res.outDir}/`);
    } else if (res.filedAs) {
      console.log(`\nHistorical version filed as: ${res.filedAs}/`);
      console.log(`  (the latest at ${res.outDir}/ is newer and was left in place)`);
      console.log(`  open ${res.filedAs}/index.html`);
    } else {
      console.log(`\nArchive written to: ${res.outDir}/`);
      if (res.archivedTo) console.log(`  previous snapshot archived to ${res.archivedTo}/`);
      console.log(`  open ${res.outDir}/index.html`);
      if (res.keepJs && !res.keepJs.singleFile) {
        console.log(
          `  note: assets were too large to inline into a single file, so canvas/WebGL\n` +
            `        visuals need a localhost origin — double-click "View archive.command"\n` +
            `        in the archive folder, or run: amber serve ${JSON.stringify(res.outDir)}`,
        );
      }
    }
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  // Expected failures get a plain message; stack traces are for actual bugs.
  console.error(`error: ${err instanceof AmberError ? err.message : err?.stack ?? err}`);
  process.exit(1);
});
