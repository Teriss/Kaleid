import { spawnSync } from "node:child_process";
import path from "node:path";

const SUITES = {
  // Fast deterministic Electron chrome & windowing smoke checks
  smoke: [
    { name: "window-chrome", script: "scripts/check-window-chrome-app.mjs" },
    { name: "music-windows", script: "scripts/check-music-windows-app.mjs" },
  ],
  // Core offline Electron E2E checks (no external network sources required)
  core: [
    { name: "window-chrome", script: "scripts/check-window-chrome-app.mjs" },
    { name: "music-windows", script: "scripts/check-music-windows-app.mjs" },
    { name: "archive-shelf", script: "scripts/check-archive-shelf-app.mjs" },
    { name: "reading-search", script: "scripts/check-reading-search-app.mjs" },
    {
      name: "reading-search-empty",
      script: "scripts/check-reading-search-empty-app.mjs",
    },
    { name: "online-novels", script: "scripts/check-online-novels-app.mjs" },
    { name: "novel-covers", script: "scripts/check-novel-covers-app.mjs" },
    {
      name: "novel-downloads",
      script: "scripts/check-novel-downloads-app.mjs",
    },
  ],
  // Extended checks including comic UI, playback navigation, and video playback
  all: [
    { name: "window-chrome", script: "scripts/check-window-chrome-app.mjs" },
    { name: "music-windows", script: "scripts/check-music-windows-app.mjs" },
    { name: "archive-shelf", script: "scripts/check-archive-shelf-app.mjs" },
    { name: "reading-search", script: "scripts/check-reading-search-app.mjs" },
    {
      name: "reading-search-empty",
      script: "scripts/check-reading-search-empty-app.mjs",
    },
    { name: "online-novels", script: "scripts/check-online-novels-app.mjs" },
    { name: "novel-covers", script: "scripts/check-novel-covers-app.mjs" },
    {
      name: "novel-downloads",
      script: "scripts/check-novel-downloads-app.mjs",
    },
    { name: "novel-requests", script: "scripts/check-novel-requests-app.mjs" },
    { name: "comic-cards", script: "scripts/check-comic-cards-app.mjs" },
    { name: "comic-info", script: "scripts/check-comic-info-app.mjs" },
    { name: "comic-previews", script: "scripts/check-comic-previews-app.mjs" },
    {
      name: "navigation-playback",
      script: "scripts/test-navigation-playback.mjs",
    },
    { name: "video-playback", script: "scripts/test-video-playback.mjs" },
  ],
};

function parseArgs(argv) {
  let suite = "core";
  let listOnly = false;
  const filters = [];
  for (const arg of argv) {
    if (arg === "--list") {
      listOnly = true;
    } else if (arg.startsWith("--suite=")) {
      suite = arg.slice("--suite=".length);
    } else if (!arg.startsWith("-")) {
      filters.push(arg);
    }
  }
  return { suite, listOnly, filters };
}

const { suite, listOnly, filters } = parseArgs(process.argv.slice(2));
const selected = SUITES[suite];
if (!selected) {
  console.error(
    `Unknown E2E suite "${suite}". Available suites: ${Object.keys(SUITES).join(", ")}`,
  );
  process.exit(2);
}

const targets = filters.length
  ? selected.filter((entry) =>
      filters.some(
        (filter) =>
          entry.name === filter ||
          entry.name.includes(filter) ||
          entry.script.includes(filter),
      ),
    )
  : selected;

if (listOnly) {
  for (const entry of targets) {
    console.log(`${entry.name}\t${entry.script}`);
  }
  process.exit(0);
}

if (targets.length === 0) {
  console.error(`No E2E specs matched filter(s): ${filters.join(", ")}`);
  process.exit(2);
}

const results = [];
let failed = false;

for (const entry of targets) {
  const startedAt = Date.now();
  console.log(`\n==> [e2e:${entry.name}] node ${entry.script}`);
  const run = spawnSync(process.execPath, [path.resolve(entry.script)], {
    stdio: "inherit",
    env: process.env,
  });
  const elapsedMs = Date.now() - startedAt;
  const ok = run.status === 0;
  results.push({ name: entry.name, ok, status: run.status ?? 1, elapsedMs });
  if (!ok) {
    failed = true;
    console.error(
      `[e2e:${entry.name}] FAILED (exit ${run.status ?? 1}, ${elapsedMs}ms)`,
    );
  } else {
    console.log(`[e2e:${entry.name}] PASSED (${elapsedMs}ms)`);
  }
}

console.log("\n=== E2E Summary ===");
for (const r of results) {
  console.log(
    `  ${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(22)} ${r.elapsedMs}ms`,
  );
}

if (failed) {
  process.exit(1);
}
