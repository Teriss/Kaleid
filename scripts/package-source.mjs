import fs from "node:fs/promises";
import path from "node:path";
import { zipSync } from "fflate";
const files = {};
async function collect(target, optional = false) {
  let stat;
  try {
    stat = await fs.stat(target);
  } catch (error) {
    if (optional && error?.code === "ENOENT") return;
    throw error;
  }
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(target))
      await collect(path.join(target, entry), optional);
  } else
    files[target.replaceAll("\\", "/")] = new Uint8Array(
      await fs.readFile(target),
    );
}
const optionalEntries = new Set([
  "tests/unit/comicTagTranslations.test.ts",
  "scripts/test-navigation.mjs",
]);
for (const name of [
  ".gitattributes",
  "src",
  "native/Cargo.toml",
  "native/Cargo.lock",
  "native/kaleid-core/Cargo.toml",
  "native/kaleid-core/src",
  "native/kaleid-core/tests",
  "native/kaleid-script-host/Cargo.toml",
  "native/kaleid-script-host/src",
  "native/kaleid-script-host/tests",
  "native/kaleid-native/Cargo.toml",
  "native/kaleid-native/build.rs",
  "native/kaleid-native/src",
  "native/video-host/Cargo.toml",
  "native/video-host/src",
  "native/video-host/tests",
  "scripts/prepare-video.mjs",
  "scripts/prepare-comic.mjs",
  "scripts/prepare-rust.mjs",
  "scripts/audit-comic-sources.mjs",
  "scripts/audit-comic-sources-app.mjs",
  "scripts/audit-novel-sources-app.mjs",
  "scripts/check-online-novels-app.mjs",
  "scripts/check-reading-search-app.mjs",
  "scripts/check-novel-covers-app.mjs",
  "tests/unit/onlineNovels.test.ts",
  "tests/unit/comicRuntime.test.ts",
  "tests/unit/comicTagTranslations.test.ts",
  "tests/unit/readingSearch.test.ts",
  "tests/unit/navigation.test.ts",
  "tests/unit/kaleidNative.test.ts",
  "scripts/merge-comic-source-report.mjs",
  "scripts/comic-sources-baseline.json",
  "scripts/comic-runtime.json",
  "scripts/video-runtime.json",
  "scripts/video-licenses",
  "scripts/video-shaders",
  "scripts/test-video.mjs",
  "scripts/test-video-tools.mjs",
  "scripts/test-video-playback.mjs",
  "scripts/test-navigation.mjs",
  "scripts/test-navigation-playback.mjs",
  "scripts/benchmark-video.mjs",
  "scripts/generate-icon.mjs",
  "scripts/package-source.mjs",
  "build/kaleid-icon.png",
  "vendor",
  "docs/source-api.md",
  "package.json",
  "package-lock.json",
  "electron.vite.config.ts",
  "vitest.config.ts",
  "tsconfig.json",
  "README.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
])
  await collect(name, optionalEntries.has(name));
await fs.mkdir("artifacts", { recursive: true });
await fs.writeFile("artifacts/Kaleid-Source.zip", zipSync(files, { level: 6 }));
console.log(`Source archive created: ${Object.keys(files).length} files`);
