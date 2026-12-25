// Packaging: what `npm pack` ships, how the package loads, and the fields that say where it runs. No network.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// npm is npm.cmd on Windows, which needs a shell to start. One command string: these args are fixed words.
const npm = (args, cwd) => spawnSync(`npm ${args.join(" ")}`, { cwd, encoding: "utf8", shell: true });

test("npm pack ships dist, the README and the LICENSE, and nothing else", () => {
  // --ignore-scripts: prepack would clean and rebuild dist under the other test files reading it.
  const run = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], root);
  assert.equal(run.status, 0, run.stderr);
  const [{ files }] = JSON.parse(run.stdout);
  const paths = files.map((file) => file.path).sort();
  for (const must of ["LICENSE", "README.md", "package.json", "dist/index.js", "dist/index.d.ts", "dist/client.js", "dist/stream.js", "dist/board.js", "dist/cli.js", "dist/mcp.js", "dist/mcp-tools.js"]) {
    assert.ok(paths.includes(must), `${must} isn't in the package: ${paths.join(", ")}`);
  }
  const stray = paths.filter((path) => !["LICENSE", "README.md", "package.json"].includes(path) && !path.startsWith("dist/"));
  assert.deepEqual(stray, []);
});

test("the package's LICENSE is the repo's, word for word", () => {
  const text = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  assert.equal(text(join(root, "LICENSE")), text(join(root, "..", "LICENSE")));
  assert.equal(pkg.license, "MIT");
});

test("require() finds the package, and gets the same Client as import", async () => {
  const require = createRequire(import.meta.url);
  // The package is ESM. Node 20.19+ and 22.12+ load it with require(); older Node refuses with ERR_REQUIRE_ESM,
  // whose message says to use import(). Without a `default` export condition, require() can't even find it.
  if (process.features.require_module) {
    const viaRequire = require("oddsfloor");
    const viaImport = await import("oddsfloor");
    assert.equal(typeof viaRequire.Client, "function");
    assert.equal(viaRequire.Client, viaImport.Client);
  } else {
    assert.throws(() => require("oddsfloor"), { code: "ERR_REQUIRE_ESM" });
  }
});

test("Node 20 or newer, typed against Node 20, with a default export condition", () => {
  // Node 18 is past its end of life.
  assert.equal(pkg.engines.node, ">=20");
  assert.match(pkg.devDependencies["@types/node"], /^\^20\.\d+\.\d+$/, "a real range, not an open-ended one");
  assert.deepEqual(pkg.exports["."], { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" });
});

test("prepack cleans dist before it builds, so a file left from an old build never ships", () => {
  assert.equal(pkg.scripts.prepack, "npm run clean && npm run build");
  // The clean script, run in a copy with a stale build, takes dist away whole.
  const dir = mkdtempSync(join(tmpdir(), "oddsfloor-clean-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "clean-check", private: true, scripts: { clean: pkg.scripts.clean } }));
    mkdirSync(join(dir, "dist", "old"), { recursive: true });
    writeFileSync(join(dir, "dist", "old", "stale.js"), "export {};\n");
    const run = npm(["run", "clean"], dir);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(dir, "dist")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
