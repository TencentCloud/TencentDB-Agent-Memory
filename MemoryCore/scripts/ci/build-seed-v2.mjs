#!/usr/bin/env node

// Compiles scripts/seed-v2 when its source directory is present; public checkouts omit it.
import { lstatSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const root = path.resolve(import.meta.dirname, "../..");
const sourceDir = path.join(root, "scripts/seed-v2");

let stats;
try {
  stats = lstatSync(sourceDir);
} catch (err) {
  if (err.code === "ENOENT") {
    console.log("build:seed-v2: scripts/seed-v2 not found, skipping");
    process.exit(0);
  }
  console.error(`build:seed-v2: cannot stat scripts/seed-v2: ${err.message}`);
  process.exit(1);
}
if (!stats.isDirectory()) {
  console.error("build:seed-v2: scripts/seed-v2 is not a directory");
  process.exit(1);
}

const require = createRequire(import.meta.url);
let tsc;
try {
  tsc = require.resolve("typescript/bin/tsc", { paths: [root] });
} catch {
  console.error("build:seed-v2: typescript is not installed (run npm install)");
  process.exit(1);
}
const result = spawnSync(process.execPath, [tsc, "--project", "scripts/seed-v2/tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.signal) {
  console.error(`build:seed-v2: tsc terminated by signal ${result.signal}`);
}
process.exit(result.status ?? 1);
