import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binName =
  process.platform === "win32"
    ? "kaleid-script-host.exe"
    : "kaleid-script-host";
const nativeLibName =
  process.platform === "win32"
    ? "kaleid_native.dll"
    : process.platform === "darwin"
      ? "libkaleid_native.dylib"
      : "libkaleid_native.so";
const cargoTargetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(root, process.env.CARGO_TARGET_DIR)
  : path.join(root, "native/target");

const build = spawnSync(
  "cargo",
  [
    "build",
    "--release",
    "--manifest-path",
    "native/Cargo.toml",
    "--target-dir",
    cargoTargetDir,
    "-p",
    "kaleid-script-host",
    "-p",
    "kaleid-native",
  ],
  { cwd: root, stdio: "inherit", windowsHide: true },
);
if (build.error) throw build.error;
if (build.status !== 0)
  throw new Error(
    `cargo build kaleid-script-host + kaleid-native exited with ${build.status}`,
  );

const sourceBin = path.join(cargoTargetDir, "release", binName);
const outputDir = path.join(root, "artifacts/script-runtime");
await fs.mkdir(outputDir, { recursive: true });
const targetBin = path.join(outputDir, binName);
await fs.copyFile(sourceBin, targetBin);
const stat = await fs.stat(targetBin);
console.log(
  `Script host runtime ready: ${targetBin} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`,
);

const sourceNative = path.join(cargoTargetDir, "release", nativeLibName);
const nativeOutputDir = path.join(root, "artifacts/native");
await fs.mkdir(nativeOutputDir, { recursive: true });
const targetNative = path.join(nativeOutputDir, "kaleid-native.node");
await fs.copyFile(sourceNative, targetNative);
const nativeStat = await fs.stat(targetNative);
console.log(
  `Native addon ready: ${targetNative} (${(nativeStat.size / (1024 * 1024)).toFixed(2)} MiB)`,
);
