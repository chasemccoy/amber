/** How amber decides a static archive reads as blank (see inspectArchive). */

import { test } from "node:test";
import assert from "node:assert/strict";
import { hiddenShare, type ContentBox } from "../src/render.js";

const box = (y: number, h: number, hidden: boolean, x = 0, w = 600): ContentBox => ({ x, y, w, h, hidden });

test("a page whose sections wait at opacity 0 is mostly hidden", () => {
  // agora.xyz without its JavaScript: only the footer shows.
  assert.ok(hiddenShare([box(0, 1800, true), box(1800, 200, false)]) > 0.85);
});

test("an ordinary page, and one with a few faded extras, is not", () => {
  assert.equal(hiddenShare([box(0, 2000, false)]), 0);
  assert.ok(hiddenShare([box(0, 1800, false), box(1800, 200, true)]) < 0.15);
});

test("hidden content lying over visible content does not count", () => {
  // Nine faded slides under the current one; a closed full-page menu.
  const slides = Array.from({ length: 9 }, () => box(0, 400, true));
  assert.equal(hiddenShare([...slides, box(0, 400, false)]), 0);
  assert.equal(hiddenShare([box(0, 2000, true), box(0, 2000, false)]), 0);
});

test("a nearly empty page is not judged", () => {
  assert.equal(hiddenShare([box(0, 20, true, 0, 100)]), 0);
  assert.equal(hiddenShare([]), 0);
});
