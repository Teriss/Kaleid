import fs from "node:fs/promises";
import path from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import yauzl from "yauzl";
import iconv from "iconv-lite";
import { detect } from "chardet";
import type { ComicArchives } from "../comicArchive";
import { isWithin, safeArchiveEntry } from "../core";
import type { LibraryDbContext } from "./db";
import type { FolderService } from "./folders";

const ZIP_FILE_LIMIT = 64 * 1024 * 1024;

export async function zipEntries(file: string): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error || new Error("无法读取压缩包"));
      const entries: yauzl.Entry[] = [];
      let total = 0;
      zip.on("error", reject);
      zip.on("entry", (entry: yauzl.Entry) => {
        total += entry.uncompressedSize;
        if (
          !safeArchiveEntry(entry.fileName) ||
          entry.uncompressedSize > ZIP_FILE_LIMIT ||
          entries.length > 20000 ||
          total > 1024 * 1024 * 1024
        ) {
          zip.close();
          reject(new Error("压缩包含不安全路径或内容超过限制"));
          return;
        }
        entries.push(entry);
        zip.readEntry();
      });
      zip.on("end", () => resolve(entries));
      zip.readEntry();
    });
  });
}

export async function zipRead(file: string, name: string): Promise<Buffer> {
  if (!safeArchiveEntry(name)) throw new Error("不安全的压缩包路径");
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error || new Error("无法打开压缩包"));
      let matched = false;
      zip.on("error", reject);
      zip.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName !== name) {
          zip.readEntry();
          return;
        }
        matched = true;
        if (entry.uncompressedSize > ZIP_FILE_LIMIT) {
          zip.close();
          reject(new Error("压缩条目过大"));
          return;
        }
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            zip.close();
            reject(err || new Error("无法读取条目"));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on("data", (chunk) => {
            size += chunk.length;
            if (size > ZIP_FILE_LIMIT) {
              stream.destroy(new Error("解压内容过大"));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", (e) => {
            zip.close();
            reject(e);
          });
          stream.on("end", () => {
            zip.close();
            resolve(Buffer.concat(chunks));
          });
        });
      });
      zip.on("end", () => {
        if (!matched) reject(new Error("找不到压缩包条目"));
      });
      zip.readEntry();
    });
  });
}

const krcXorKey = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce,
  0xd2, 0x6e, 0x69,
]);

export function decodeKrc(data: Buffer) {
  if (data.length < 4 || data.subarray(0, 4).toString("ascii") !== "krc1")
    return data;
  const compressed = Buffer.from(data.subarray(4));
  for (let index = 0; index < compressed.length; index++)
    compressed[index] ^= krcXorKey[index % krcXorKey.length];
  try {
    return inflateSync(compressed);
  } catch {
    return inflateRawSync(compressed);
  }
}

export function createTextService(
  ctx: LibraryDbContext,
  folders: FolderService,
  comicArchives: ComicArchives,
) {
  async function readText(id: string, encoding?: string) {
    const media = ctx.item(id);
    if (media.type !== "novel" || media.ext !== "txt")
      throw new Error("不是 TXT 小说");
    const file = await ctx.authorizedFile(media);
    if ((await fs.stat(file)).size > 50 * 1024 * 1024)
      throw new Error("TXT 超过 50 MB，请拆分后阅读");
    const data = await fs.readFile(file);
    const detected =
      encoding ||
      (["UTF-8", "ASCII"].includes(detect(data) || "") ? "utf-8" : "gb18030");
    if (!["utf-8", "gb18030", "utf16-le", "utf16-be"].includes(detected))
      throw new Error("不支持的编码");
    return { text: iconv.decode(data, detected), encoding: detected };
  }

  async function lyrics(id: string) {
    const media = ctx.item(id);
    if (media.type !== "music") return null;
    const matched = ctx.db
      .prepare("SELECT lyric FROM music_overrides WHERE mediaId=?")
      .get(id) as { lyric?: string } | undefined;
    if (matched?.lyric) return matched.lyric;
    const file = await ctx.authorizedFile(media);
    const embedded = JSON.parse(
      (ctx.db.prepare("SELECT metadata FROM media WHERE id=?").get(id) as any)
        .metadata,
    ).embeddedLyrics;
    if (typeof embedded === "string" && embedded) return embedded;
    const base = file.slice(0, -path.extname(file).length);
    for (const extension of [
      ".lrc",
      ".ttml",
      ".xml",
      ".vtt",
      ".qrc",
      ".yrc",
      ".krc",
    ]) {
      try {
        const resolved = await fs.realpath(base + extension);
        if (!isWithin(path.dirname(file), resolved)) continue;
        const stat = await fs.stat(resolved);
        if (stat.size > 2 * 1024 * 1024) continue;
        let data: Uint8Array = await fs.readFile(resolved);
        if (extension === ".krc") {
          try {
            data = decodeKrc(Buffer.from(data));
          } catch {
            continue;
          }
        }
        const encoding = detect(data) === "UTF-8" ? "utf-8" : "gb18030";
        return iconv.decode(data, encoding).replace(/^\uFEFF/, "");
      } catch (error: any) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      }
    }
    return null;
  }

  async function resource(id: string, variant: string, index?: number) {
    const folder = folders.folderTokens.get(id);
    if (folder && variant === "cover") {
      const lib = ctx.library(folder.libraryId);
      if (!lib.roots.some((root) => isWithin(root, folder.path)))
        throw new Error("文件夹不在授权范围内");
      const entry = folders
        .folderIndex(folder.libraryId, lib.type)
        .toFolderItem(folder.path, folder.libraryId);
      if (!entry?.cover) throw new Error("文件夹媒体没有缩略图");
      return {
        path: path.join(ctx.dataDir, "cache", entry.cover),
        mime: "image/jpeg",
      };
    }
    const media = ctx.item(id);
    const file = await ctx.authorizedFile(media);
    if (variant === "cover") {
      if (!media.cover) throw new Error("没有封面");
      return {
        path: path.join(ctx.dataDir, "cache", media.cover),
        mime: "image/jpeg",
      };
    }
    if (variant === "page") {
      if (media.type !== "comic") throw new Error("不是漫画");
      return { path: await comicArchives.page(file, index ?? -1) };
    }
    if (media.ext === "epub") {
      if ((await fs.stat(file)).size > 200 * 1024 * 1024)
        throw new Error("EPUB 超过 200 MB");
      await zipEntries(file);
    }
    if (media.ext === "folder") throw new Error("目录不能作为文件打开");
    return { path: file };
  }

  return { readText, lyrics, resource };
}
