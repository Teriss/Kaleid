import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import sharp from "sharp";
import { loadKaleidNative, resolveKaleidNativePath } from "../../src/main/kaleidNative";
import { ComicArchives } from "../../src/main/comicArchive";
import { zipEntries, zipRead } from "../../src/main/library/text";

let tempRoot = "";

beforeAll(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kaleid-native-test-"));
});

afterAll(async () => {
  if (tempRoot) {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

describe("kaleid-native N-API addon integration", () => {
  it("resolves and loads kaleid-native.node cleanly", () => {
    const addonPath = resolveKaleidNativePath();
    expect(addonPath.endsWith("kaleid-native.node")).toBe(true);
    const native = loadKaleidNative();
    expect(typeof native.scanDirectoriesAsync).toBe("function");
    expect(typeof native.parseAudioMetadataAsync).toBe("function");
    expect(typeof native.listArchiveAsync).toBe("function");
    expect(typeof native.readArchiveEntryAsync).toBe("function");
    expect(typeof native.probeImageFileAsync).toBe("function");
    expect(typeof native.createThumbnailFileAsync).toBe("function");
  });

  it("scans directories in parallel with incremental change detection and BLAKE3 hashing", async () => {
    const native = loadKaleidNative();
    const scanDir = path.join(tempRoot, "scan");
    await fs.mkdir(path.join(scanDir, "a"), { recursive: true });
    await fs.mkdir(path.join(scanDir, "b"), { recursive: true });
    await fs.mkdir(path.join(scanDir, ".hidden"), { recursive: true });
    await fs.mkdir(path.join(scanDir, "node_modules"), { recursive: true });

    const png = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 20, g: 140, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const fileA = path.join(scanDir, "a", "001.png");
    const fileB = path.join(scanDir, "b", "002.png");
    await fs.writeFile(fileA, png);
    await fs.writeFile(fileB, png);
    await fs.writeFile(path.join(scanDir, ".hidden", "skip.png"), png);
    await fs.writeFile(path.join(scanDir, "node_modules", "skip.png"), png);

    const first = await native.scanDirectoriesAsync({
      roots: [scanDir],
      extensions: [".png"],
      computeBlake3: true,
      caseInsensitivePaths: process.platform === "win32",
    });

    expect(first.errors).toBe(0);
    expect(first.entries.length).toBe(2);
    expect(first.entries.every((e) => e.status === "added")).toBe(true);
    expect(first.entries[0].blake3).toBe(native.hashBytesBlake3Sync(png));

    const known: Record<string, { size: number; mtimeMs: number; blake3?: string }> = {};
    for (const entry of first.entries) {
      known[entry.path] = {
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        blake3: entry.blake3,
      };
    }

    const updatedPng = await sharp({
      create: { width: 48, height: 48, channels: 4, background: { r: 200, g: 50, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    await fs.writeFile(fileB, updatedPng);

    const second = await native.scanDirectoriesAsync({
      roots: [scanDir],
      extensions: [".png"],
      known,
      computeBlake3: true,
      caseInsensitivePaths: process.platform === "win32",
    });

    const aEntry = second.entries.find((e) => e.path.endsWith("001.png"));
    const bEntry = second.entries.find((e) => e.path.endsWith("002.png"));
    expect(aEntry?.status).toBe("unchanged");
    expect(bEntry?.status).toBe("modified");

    const fileHash = await native.hashFileBlake3Async(fileB);
    expect(fileHash).toBe(native.hashBytesBlake3Sync(updatedPng));
  });

  it("reads ZIP/CBZ archives natively via ComicArchives and text helpers (no yauzl)", async () => {
    const page1 = await sharp({
      create: { width: 120, height: 180, channels: 3, background: { r: 100, g: 120, b: 140 } },
    })
      .png()
      .toBuffer();
    const page2 = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 200, g: 80, b: 60 } },
    })
      .png()
      .toBuffer();
    const comicInfoXml = Buffer.from(
      "<ComicInfo><Title>Native Rust Comic</Title><Writer>Kaleid</Writer></ComicInfo>",
      "utf8",
    );

    const cbzPath = path.join(tempRoot, "sample.cbz");
    await fs.writeFile(
      cbzPath,
      Buffer.from(
        zipSync({
          "001.png": new Uint8Array(page1),
          "002.png": new Uint8Array(page2),
          "ComicInfo.xml": new Uint8Array(comicInfoXml),
        }),
      ),
    );

    // EPUB/ZIP helpers in library/text.ts
    const entries = await zipEntries(cbzPath);
    expect(entries.map((e) => e.fileName).sort()).toEqual([
      "001.png",
      "002.png",
      "ComicInfo.xml",
    ]);
    const xmlBuf = await zipRead(cbzPath, "ComicInfo.xml");
    expect(xmlBuf.toString("utf8")).toContain("Native Rust Comic");

    // ComicArchives manifest, page extraction, and fast native dimension probing
    const archives = new ComicArchives(path.join(tempRoot, "comic-cache"), "");
    const manifest = await archives.manifest(cbzPath);
    expect(manifest.pages.length).toBe(2);
    expect(manifest.info.title).toBe("Native Rust Comic");

    const dims0 = await archives.dimensions(cbzPath, 0);
    expect(dims0).toEqual({ width: 120, height: 180 });
    const dims1 = await archives.dimensions(cbzPath, 1);
    expect(dims1).toEqual({ width: 200, height: 100 });
    await archives.clear();
  });

  it("probes image dimensions and generates resized JPEG thumbnails with fast_image_resize", async () => {
    const native = loadKaleidNative();
    const srcPng = await sharp({
      create: { width: 1280, height: 640, channels: 4, background: { r: 240, g: 120, b: 60, alpha: 0.5 } },
    })
      .png()
      .toBuffer();

    const srcFile = path.join(tempRoot, "source.png");
    const thumbFile = path.join(tempRoot, "thumb.jpg");
    await fs.writeFile(srcFile, srcPng);

    const probed = await native.probeImageFileAsync(srcFile);
    expect(probed).toEqual({ format: "png", width: 1280, height: 640 });

    const thumbRes = await native.createThumbnailFileAsync(srcFile, thumbFile, {
      maxWidth: 640,
      maxHeight: 640,
      quality: 82,
      backgroundRgb: [0x19, 0x19, 0x1f],
    });
    expect(thumbRes.width).toBe(640);
    expect(thumbRes.height).toBe(320);
    expect(thumbRes.bytesWritten).toBeGreaterThan(0);

    const thumbProbe = await native.probeImageFileAsync(thumbFile);
    expect(thumbProbe).toEqual({ format: "jpeg", width: 640, height: 320 });
  });

  it("parses audio metadata natively with lofty", async () => {
    const native = loadKaleidNative();
    // Create a valid 1-second 8kHz mono PCM WAV file
    const sampleRate = 8000;
    const dataSize = 8000;
    const wav = Buffer.alloc(44 + dataSize, 128);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(dataSize, 40);

    const wavPath = path.join(tempRoot, "tone.wav");
    await fs.writeFile(wavPath, wav);

    const meta = await native.parseAudioMetadataAsync(wavPath, false);
    expect(meta.sampleRate).toBe(8000);
    expect(meta.channels).toBe(1);
    expect(meta.durationSecs).toBeGreaterThanOrEqual(0.95);
    expect(meta.durationSecs).toBeLessThanOrEqual(1.05);
  });
});
