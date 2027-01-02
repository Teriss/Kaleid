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
const optionalEntries = new Set(["tests/e2e"]);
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
  "scripts",
  "tests/unit",
  "tests/e2e",
  "build/kaleid-icon.png",
  "vendor",
  "docs",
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
