// Proves the Board tests can fail. A test that can't fail proves nothing, so this breaks the built board.js on
// purpose, in a copy, and checks that test/board.check.mjs goes red on the break, and green on an unbroken copy
// loaded the same way (the control: it shows the copy is what gets tested).

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const built = readFileSync(fileURLToPath(new URL("../dist/board.js", import.meta.url)), "utf8");
const boardTests = fileURLToPath(new URL("./board.check.mjs", import.meta.url));

// The four apply lines as tsc writes them (each loop's body on its own line).
const EVENTS_REMOVED = /for \(const id of entries\(events\?\.removed\)\)\s*this\.#dropGame\(gameKey\(channel, \{ event: id \}\)\);/;
const REMOVED = /for \(const entry of entries\(frame\.removed\)\)\s*this\.#drop\(entry\);/;
const PRICES = /for \(const entry of entries\(frame\.prices\)\)\s*this\.#put\(entry\);/;

function swap(source, first, second) {
  const a = source.match(first);
  const b = source.match(second);
  assert.ok(a && b, "the apply lines weren't found in dist/board.js: update this proof to match the code");
  assert.ok(a.index < b.index);
  return source.slice(0, a.index) + b[0] + source.slice(a.index + a[0].length, b.index) + a[0] + source.slice(b.index + b[0].length);
}

// Takes the `line` out and puts it back just after `anchor`.
function moveAfter(source, line, anchor) {
  const a = source.match(line);
  assert.ok(a, "the apply line wasn't found in dist/board.js: update this proof to match the code");
  const without = source.slice(0, a.index) + source.slice(a.index + a[0].length);
  const b = without.match(anchor);
  assert.ok(b, "the anchor line wasn't found in dist/board.js: update this proof to match the code");
  const at = b.index + b[0].length;
  return `${without.slice(0, at)}\n        ${a[0]}${without.slice(at)}`;
}

function runBoardTests(source) {
  const dir = mkdtempSync(join(tmpdir(), "oddsfloor-board-"));
  try {
    const file = join(dir, "board.js");
    writeFileSync(file, source);
    const env = { ...process.env, BOARD_UNDER_TEST: file };
    // Run as a plain script, not as a child of this test run, so its own results come back as text.
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [boardTests], { env, encoding: "utf8" });
    return { status: run.status, output: `${run.stdout}\n${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("control: an unbroken copy passes", () => {
  const run = runBoardTests(built);
  assert.equal(run.status, 0, run.output);
});

test("prices applied before removed: the Board tests fail", () => {
  const broken = swap(built, REMOVED, PRICES);
  assert.notEqual(broken, built);
  const run = runBoardTests(broken);
  assert.notEqual(run.status, 0, "the Board tests passed on a broken apply order");
  assert.match(run.output, /not ok .*a price named in removed and prices in one frame stays|✖ a price named in removed and prices in one frame stays/);
  assert.match(run.output, /not ok .*live: a price in removed and prices in one frame stays|✖ live: a price in removed and prices in one frame stays/);
});

test("events.removed applied after prices: the Board tests fail", () => {
  const broken = moveAfter(built, EVENTS_REMOVED, PRICES);
  assert.notEqual(broken, built);
  const run = runBoardTests(broken);
  assert.notEqual(run.status, 0, "the Board tests passed with games dropped after their prices came");
  assert.match(run.output, /not ok .*a game sent whole again|✖ a game sent whole again/);
  // Only that one: `removed` still comes before `prices` in this copy.
  assert.doesNotMatch(run.output, /not ok .*a price named in removed|✖ a price named in removed/);
});
