/** How `amber verify` sorts what an archive asks for into problems and notes. */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeReport, findArchives, judgeRequests, missingFiles, verifyArchive } from "../src/verify.js";

const ORIGIN = "http://127.0.0.1:4000";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "amber-verify-"));

test("requests outside the archive are problems, except pages in iframes", () => {
  const r = judgeRequests(
    [
      { url: `${ORIGIN}/`, type: "document", frame: false, status: 200 },
      { url: "https://cdn.example/app.js", type: "script", frame: false },
      { url: "https://cdn.example/app.js", type: "script", frame: false }, // seen in another view
      { url: "wss://live.example/socket", type: "websocket", frame: false },
      { url: "https://www.youtube.com/embed/x", type: "document", frame: true },
      { url: "blob:http://127.0.0.1:4000/123", type: "media", frame: false },
      { url: "http://127.0.0.1:4001/other-port.js", type: "script", frame: false },
    ],
    ORIGIN,
    null,
  );
  assert.deepEqual(r.external, ["https://cdn.example/app.js", "wss://live.example/socket", "http://127.0.0.1:4001/other-port.js"]);
  assert.deepEqual(r.embeds, ["https://www.youtube.com/embed/x"]);
  assert.deepEqual(r.missing, []);
});

test("a 404 is a missing file, unless the capture already recorded it as a failed download", () => {
  const r = judgeRequests(
    [
      { url: `${ORIGIN}/assets/images/a%20b.png`, type: "image", frame: false, status: 404 },
      { url: `${ORIGIN}/images/plus.gif`, type: "image", frame: false, status: 404 },
    ],
    ORIGIN,
    { assetErrors: ["http://kottke.org/images/plus.gif: TypeError: fetch failed", "http://kottke.org/a.css?v=1: Error: HTTP 404"] },
  );
  assert.deepEqual(r.missing, ["assets/images/a b.png"]);
  assert.deepEqual(r.notSaved, ["images/plus.gif"]);
});

test("missingFiles compares the manifest with the disk, and knows single-file archives have no assets/", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "assets/here.png"), "x");
  const assets = [
    { url: "https://e.com/here.png", localPath: "assets/here.png", ok: true },
    { url: "https://e.com/gone.css", localPath: "assets/gone.css", ok: true },
    { url: "https://e.com/failed.png", localPath: "", ok: false },
  ];
  assert.deepEqual(missingFiles(dir, { assets }), ["assets/gone.css"]);
  assert.deepEqual(missingFiles(dir, { assets, keepJs: { singleFile: true } }), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("without a browser, verifyArchive still catches a half-copied archive", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ assets: [{ url: "https://e.com/a.css", localPath: "assets/a.css", ok: true }] }));
  const r = await verifyArchive(dir, null);
  assert.equal(r.ok, false);
  assert.equal(r.browser, false);
  assert.deepEqual(r.missing, ["assets/a.css"]);
  fs.rmSync(path.join(dir, "index.html"));
  assert.equal((await verifyArchive(dir, null)).failure, "no index.html");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("findArchives lists versions and hollow archives, and skips unrelated folders", () => {
  const root = tmp();
  const mk = (rel: string, file?: string) => {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    if (file) fs.writeFileSync(path.join(root, rel, file), "{}");
  };
  mk("a.com", "manifest.json");
  mk("a.com/versions/20200101T000000Z", "manifest.json");
  mk("hollow.com/assets/images");
  mk("notes");
  mk(".amber-tmp-1", "manifest.json");
  fs.writeFileSync(path.join(root, "index.html"), "");
  assert.deepEqual(findArchives(root), ["a.com", path.join("a.com", "versions", "20200101T000000Z"), "hollow.com"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("describeReport puts problems before notes and shortens long lists", () => {
  const lines = describeReport({
    ok: false, browser: true, embeds: ["https://y.com/e"], notSaved: ["a"], scriptErrors: ["x", "y"], missing: [],
    external: ["https://e.com/1", "https://e.com/2", "https://e.com/3", "https://e.com/4"],
  });
  assert.equal(lines[0], "4 loads from the live web:");
  assert.equal(lines[4], "  ... and 1 more");
  assert.match(lines[5]!, /^note: 1 embed still live/);
  assert.equal(lines.at(-1), "note: 2 script errors");
});
