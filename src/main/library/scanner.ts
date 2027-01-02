import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { parseFile } from "music-metadata";
import type { MediaType, ScanStatus } from "../../shared/types";
import type { ComicArchives } from "../comicArchive";
import type { ComicLibrary } from "../comicLibrary";
import { EXTENSIONS, isWithin, naturalSort, normalized } from "../core";
import {
  tryLoadKaleidNative,
  type NativeKnownFileState,
  type NativeScannedEntry,
} from "../kaleidNative";
import { probeVideo, videoPoster, VIDEO_INFO_VERSION } from "../videoFiles";
import type { LibraryDbContext } from "./db";
import type { FolderService } from "./folders";
import { zipEntries, zipRead } from "./text";

async function walk(
  root: string,
  visit: (file: string, isDir: boolean) => Promise<void>,
  control: { cancelled: boolean },
  errors: () => void,
) {
  if (control.cancelled) return;
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    errors();
    return;
  }
  for (const entry of entries) {
    if (control.cancelled) break;
    if (
      entry.isSymbolicLink() ||
      entry.name.startsWith(".") ||
      entry.name === "node_modules" ||
      entry.name === "$RECYCLE.BIN"
    )
      continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await visit(full, true);
      await walk(full, visit, control, errors);
    } else if (entry.isFile()) await visit(full, false);
  }
}

async function settleChangedPaths(paths: string[]) {
  let previous = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = (
      await Promise.all(
        paths.map(async (file) => {
          try {
            const stat = await fs.stat(file);
            return `${file}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`;
          } catch {
            return `${file}\0missing`;
          }
        }),
      )
    ).join("\n");
    if (snapshot === previous) return;
    previous = snapshot;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export interface ScannerService {
  readonly watcherTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly pendingDirtyPaths: Map<string, Set<string>>;
  readonly pendingRescans: Set<string>;
  readonly activeScans: Map<string, { cancelled: boolean }>;
  scan(libraryId: string, reason?: "manual" | "background"): Promise<void>;
  cancelScan(id: string): void;
  purgeMediaIds(ids: string[]): Promise<void>;
  setWatcherRefresher(fn: () => Promise<void>): void;
  createLibrary(input: {
    name: string;
    type: MediaType;
    roots: string[];
  }): ReturnType<LibraryDbContext["library"]>;
  addRoots(id: string, roots: string[]): void;
  removeRoot(id: string, root: string): void;
  renameLibrary(id: string, name: string): void;
  removeLibrary(id: string): void;
  clearCache(): Promise<void>;
  resolvePaths(ids: string[]): Promise<any[]>;
  resolveTrash(ids: string[]): Promise<any[]>;
  renameTarget(id: string, name: string): Promise<void>;
  forgetPaths(paths: string[]): Promise<{ removed: string[]; errors: string[] }>;
  reveal(id: string): Promise<string>;
}

export function createScannerService(
  ctx: LibraryDbContext,
  folders: FolderService,
  comicArchives: ComicArchives,
  comicLibrary: ComicLibrary,
): ScannerService {
  const watcherTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingDirtyPaths = new Map<string, Set<string>>();
  const pendingRescans = new Set<string>();
  const activeScans = new Map<string, { cancelled: boolean }>();
  let refreshWatchers: () => Promise<void> = async () => {};

  const videoInfoQueue = new Set<string>();
  const videoInfoActive = new Set<string>();
  let videoInfoTimer: ReturnType<typeof setTimeout> | undefined;

  function enqueueVideoInfo(id: string) {
    videoInfoQueue.add(id);
    if (!videoInfoTimer) videoInfoTimer = setTimeout(drainVideoInfo, 100);
  }

  function drainVideoInfo() {
    videoInfoTimer = undefined;
    for (const id of videoInfoQueue) {
      if (videoInfoActive.size >= 2) break;
      if (videoInfoActive.has(id)) continue;
      videoInfoQueue.delete(id);
      videoInfoActive.add(id);
      void updateVideoInfo(id)
        .catch((error) => console.error("Video metadata failed", error))
        .finally(() => {
          videoInfoActive.delete(id);
          if (videoInfoQueue.size && !videoInfoTimer)
            videoInfoTimer = setTimeout(drainVideoInfo, 100);
        });
    }
  }

  async function updateVideoInfo(id: string) {
    const original = ctx.item(id);
    if (original.missing || original.type !== "video") return;
    const row = ctx.db
      .prepare("SELECT metadata FROM media WHERE id=?")
      .get(id) as any;
    const initial = JSON.parse(row.metadata);
    const file = await ctx.authorizedFile(original);
    let details: Record<string, unknown>;
    let poster: Buffer | undefined;
    try {
      details = {
        ...(await probeVideo(file)),
        videoProbeError: undefined,
        videoPosterVersion: initial.indexedVersion,
      };
      try {
        poster = await videoPoster(file, details.duration as number);
      } catch {}
    } catch (error) {
      details = {
        videoInfoVersion: VIDEO_INFO_VERSION,
        videoPosterVersion: initial.indexedVersion,
        videoProbeError: String(error).slice(-500),
      };
    }
    const latest = ctx.db
      .prepare("SELECT * FROM media WHERE id=?")
      .get(id) as any;
    if (!latest || latest.missing || latest.path !== original.path) return;
    const metadata = JSON.parse(latest.metadata);
    const stat = await fs.stat(file);
    if (
      metadata.indexedVersion !== initial.indexedVersion ||
      stat.size !== original.size ||
      Math.trunc(stat.mtimeMs) !== original.modifiedAt ||
      Math.trunc(stat.ctimeMs) !== latest.changeTimeMs
    )
      return;
    let cover = latest.cover;
    if (poster)
      cover = await ctx.thumbnail(
        poster,
        ctx.hash(`${id}:video:${initial.indexedVersion}`),
      );
    const current = ctx.db
      .prepare("SELECT metadata FROM media WHERE id=?")
      .get(id) as any;
    if (
      !current ||
      JSON.parse(current.metadata).indexedVersion !== initial.indexedVersion
    )
      return;
    Object.assign(metadata, details, { resourceVersion: Date.now() });
    ctx.db
      .prepare("UPDATE media SET metadata=?,cover=? WHERE id=?")
      .run(JSON.stringify(metadata), cover, id);
    ctx.publishIndexChange([id]);
  }

  async function purgeMediaIds(ids: string[]) {
    const removedIds: string[] = [];
    const affectedLibraries = new Set<string>();
    const types = new Set<MediaType>();
    for (const id of new Set(ids)) {
      const row = ctx.db
        .prepare("SELECT path FROM media WHERE id=?")
        .get(id) as { path: string } | undefined;
      if (!row) continue;
      const media = ctx.item(id);
      media.libraryIds.forEach((libId) => affectedLibraries.add(libId));
      types.add(media.type);
      removedIds.push(id);
      ctx.db.prepare("DELETE FROM media WHERE id=?").run(id);
      await fs.rm(path.join(ctx.dataDir, "cache", `${id}.jpg`), {
        force: true,
      });
      await fs.rm(path.join(ctx.dataDir, "cache", id), {
        recursive: true,
        force: true,
      });
      comicArchives.invalidate(row.path);
    }
    ctx.publishIndexChange(
      [],
      removedIds,
      true,
      [...affectedLibraries],
      [...types],
    );
  }

  async function scan(
    libraryId: string,
    reason: "manual" | "background" = "manual",
  ) {
    if (activeScans.has(libraryId)) return;
    const queuedWatcherScan = watcherTimers.get(libraryId);
    if (queuedWatcherScan) {
      clearTimeout(queuedWatcherScan);
      watcherTimers.delete(libraryId);
    }
    const lib = ctx.library(libraryId);
    const control = { cancelled: false };
    activeScans.set(libraryId, control);
    const dirtyPaths = pendingDirtyPaths.get(libraryId) ?? new Set<string>();
    pendingDirtyPaths.delete(libraryId);
    if (dirtyPaths.size) await settleChangedPaths([...dirtyPaths]);
    const changedIds = new Set<string>();
    let structural = false;
    const forcedDependencies = new Set<string>();
    const partial = reason === "background" && dirtyPaths.size > 0;
    let targets = [...lib.roots];
    if (partial) {
      const dirty = [...dirtyPaths];
      const candidates: string[] = [];
      for (let value of dirty) {
        if (
          lib.type === "comic" &&
          EXTENSIONS.image.has(path.extname(value).toLowerCase())
        )
          value = path.dirname(value);
        if (
          lib.type === "music" &&
          /\.(lrc|ttml|vtt|qrc|yrc|krc|jpg|jpeg|png|webp)$/i.test(value)
        ) {
          for (const row of ctx.db
            .prepare("SELECT id,path FROM media WHERE type='music' AND folder=?")
            .all(normalized(path.dirname(value))) as any[]) {
            if (
              /^(cover|folder|front)\./i.test(path.basename(value)) ||
              path.parse(row.path).name === path.parse(value).name
            ) {
              candidates.push(row.path);
              forcedDependencies.add(row.path);
            }
          }
        } else candidates.push(value);
      }
      targets = [
        ...new Set(
          candidates.flatMap((target) =>
            lib.roots.some((root) => isWithin(root, target))
              ? [target]
              : lib.roots.filter((root) => isWithin(target, root)),
          ),
        ),
      ].filter(
        (target, index, all) =>
          lib.roots.some((root) => isWithin(root, target)) &&
          !all.some((parent) => parent !== target && isWithin(parent, target)),
      );
    }
    const status: ScanStatus = {
      reason,
      libraryId,
      status: "scanning",
      found: 0,
      processed: 0,
      errors: 0,
    };
    let lastSent = 0;
    const seen = new Set<string>();
    const completeRoots: string[] = [];
    const incompleteRoots = new Set<string>();
    const emit = (force = false) => {
      if (force || Date.now() - lastSent > 180) {
        ctx.port.postMessage({ event: "scan", data: { ...status } });
        lastSent = Date.now();
      }
    };
    emit(true);
    try {
      const native = tryLoadKaleidNative();
      const knownByPath: Record<string, NativeKnownFileState> = {};
      if (native) {
        const existingRows = ctx.db
          .prepare(
            "SELECT m.path,m.size,m.modifiedAt,m.metadata FROM media m JOIN memberships s ON m.id=s.mediaId WHERE s.libraryId=? AND m.type=?",
          )
          .all(libraryId, lib.type) as Array<{
          path: string;
          size: number;
          modifiedAt: number;
          metadata: string;
        }>;
        for (const row of existingRows) {
          let pageStamp: string | undefined;
          if (lib.type === "comic") {
            try {
              const parsed = JSON.parse(row.metadata);
              if (typeof parsed?.pageStamp === "string")
                pageStamp = parsed.pageStamp;
            } catch {}
          }
          knownByPath[row.path] = {
            size: row.size,
            mtimeMs: row.modifiedAt,
            pageStamp,
          };
        }
      }

      const indexFile = async (
        file: string,
        comicDirectory = false,
        scannedEntry?: NativeScannedEntry,
      ) => {
        if (control.cancelled) return;
        const canonical = normalized(file);
        if (seen.has(canonical)) return;
        status.found++;
        status.current = path.basename(file);
        emit();
        try {
          if (
            scannedEntry &&
            scannedEntry.status === "unchanged" &&
            !forcedDependencies.has(canonical)
          ) {
            const fastOld: any = ctx.db
              .prepare("SELECT * FROM media WHERE type=? AND path=?")
              .get(lib.type, canonical);
            if (fastOld && !fastOld.missing) {
              const fastMeta = JSON.parse(fastOld.metadata);
              const coverReady =
                !fastOld.cover ||
                (await fs
                  .access(path.join(ctx.dataDir, "cache", fastOld.cover))
                  .then(
                    () => true,
                    () => false,
                  ));
              const needsCoverRetry =
                !fastOld.cover &&
                (reason === "manual" ||
                  typeof fastMeta.indexedVersion !== "string");
              const comicVersionOk =
                lib.type !== "comic" || fastMeta.comicIndexVersion === 1;
              if (coverReady && !needsCoverRetry && comicVersionOk) {
                seen.add(canonical);
                const membership = ctx.db
                  .prepare(
                    "INSERT OR IGNORE INTO memberships(libraryId,mediaId) VALUES(?,?)",
                  )
                  .run(libraryId, fastOld.id);
                if (membership.changes) {
                  changedIds.add(fastOld.id);
                  structural = true;
                }
                if (
                  lib.type === "video" &&
                  (fastMeta.videoInfoVersion !== VIDEO_INFO_VERSION ||
                    (!fastOld.cover &&
                      (reason === "manual" ||
                        fastMeta.videoPosterVersion !==
                          fastMeta.indexedVersion)))
                )
                  enqueueVideoInfo(fastOld.id);
                status.processed++;
                emit();
                return;
              }
            }
          }
          const stat = await fs.stat(file);
          seen.add(canonical);
          let existing = ctx.db
            .prepare("SELECT id FROM media WHERE type=? AND path=?")
            .get(lib.type, canonical) as { id: string } | undefined;
          const fileIdentity =
            Number.isSafeInteger(stat.ino) && stat.ino > 0
              ? `${stat.dev}:${stat.ino}`
              : null;
          if (!existing && fileIdentity) {
            const candidates = ctx.db
              .prepare(
                `SELECT m.id,m.path FROM media m JOIN memberships s ON s.mediaId=m.id
               WHERE s.libraryId=? AND m.type=? AND m.fileIdentity=?`,
              )
              .all(libraryId, lib.type, fileIdentity) as {
              id: string;
              path: string;
            }[];
            const missing: typeof candidates = [];
            for (const candidate of candidates) {
              try {
                await fs.lstat(candidate.path);
              } catch (error: any) {
                if (error?.code === "ENOENT" || error?.code === "ENOTDIR")
                  missing.push(candidate);
              }
            }
            if (missing.length === 1) existing = { id: missing[0].id };
          }
          const id = existing?.id ?? ctx.hash(`${lib.type}:${canonical}`);
          const old: any = ctx.db
            .prepare("SELECT * FROM media WHERE id=?")
            .get(id);
          const ext = comicDirectory
            ? "folder"
            : path.extname(file).slice(1).toLowerCase();
          const oldMetadata = old ? JSON.parse(old.metadata) : {};
          const version = `${stat.size}:${Math.trunc(stat.mtimeMs)}:${Math.trunc(stat.ctimeMs)}`;
          let pageStamp = scannedEntry?.pageStamp ?? "";
          if (comicDirectory && !pageStamp) {
            const pages = (await fs.readdir(file))
              .filter((name) =>
                EXTENSIONS.image.has(path.extname(name).toLowerCase()),
              )
              .sort(naturalSort);
            pageStamp = (
              await Promise.all(
                pages.map(async (name) => {
                  const st = await fs.stat(path.join(file, name));
                  return `${name}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
                }),
              )
            ).join("|");
          }
          const contentChanged =
            !old ||
            old.size !== stat.size ||
            old.modifiedAt !== Math.trunc(stat.mtimeMs) ||
            (old.path === canonical &&
              old.changeTimeMs !== Math.trunc(stat.ctimeMs));
          const changed =
            !old ||
            old.size !== stat.size ||
            old.modifiedAt !== Math.trunc(stat.mtimeMs) ||
            (old.path === canonical &&
              old.changeTimeMs !== Math.trunc(stat.ctimeMs)) ||
            forcedDependencies.has(canonical) ||
            (!old.cover &&
              (reason === "manual" ||
                oldMetadata.indexedVersion !== version)) ||
            (old.cover &&
              !(await fs.access(path.join(ctx.dataDir, "cache", old.cover)).then(
                () => true,
                () => false,
              ))) ||
            (comicDirectory && pageStamp !== oldMetadata.pageStamp) ||
            (lib.type === "comic" && oldMetadata.comicIndexVersion !== 1);
          if (contentChanged && lib.type === "music" && old)
            ctx.db.prepare("DELETE FROM music_overrides WHERE mediaId=?").run(id);
          if (contentChanged && lib.type === "video" && old)
            ctx.db.prepare("UPDATE media SET progress=NULL WHERE id=?").run(id);
          let metadata: Record<string, unknown> = old
            ? JSON.parse(old.metadata)
            : {};
          let cover = old?.cover ?? null;
          let title =
            (old && (old.path === canonical || lib.type === "music")
              ? old.title
              : undefined) ??
            path.basename(
              file,
              comicDirectory ? undefined : path.extname(file),
            );
          if (changed) {
            metadata = {};
            cover = null;
            try {
              if (lib.type === "image") {
                let dims: { width?: number; height?: number } | undefined;
                if (native) {
                  try {
                    const probed = await native.probeImageFileAsync(file);
                    dims = { width: probed.width, height: probed.height };
                  } catch {
                    // Fall back to sharp for formats unsupported by image crate.
                  }
                }
                if (!dims) {
                  const info = await sharp(file).metadata();
                  dims = { width: info.width, height: info.height };
                }
                metadata = dims;
                cover = await ctx.thumbnail(file, id);
              }
              if (lib.type === "music") {
                let parsedByNative = false;
                if (native) {
                  try {
                    const audio = await native.parseAudioMetadataAsync(
                      file,
                      true,
                    );
                    metadata = {
                      artist: audio.artist,
                      album: audio.album,
                      duration: audio.durationSecs,
                      replayGainDb: audio.replayGainDb,
                      embeddedLyrics: audio.embeddedLyrics,
                    };
                    title = audio.title || title;
                    if (audio.coverData && audio.coverData.length > 0) {
                      cover = await ctx.thumbnail(
                        Buffer.from(audio.coverData),
                        id,
                      );
                    }
                    parsedByNative = true;
                  } catch {
                    // Fall back to music-metadata if lofty cannot decode an exotic container.
                  }
                }
                if (!parsedByNative) {
                  const parsed = await parseFile(file, { duration: true });
                  metadata = {
                    artist: parsed.common.artist,
                    album: parsed.common.album,
                    duration: parsed.format.duration,
                    replayGainDb:
                      parsed.common.replaygain_track_gain?.dB ??
                      parsed.common.replaygain_album_gain?.dB,
                    embeddedLyrics: parsed.common.lyrics
                      ?.map((entry) => entry.text)
                      .filter(Boolean)
                      .join("\n")
                      .slice(0, 2 * 1024 * 1024),
                  };
                  title = parsed.common.title || title;
                  if (parsed.common.picture?.[0])
                    cover = await ctx.thumbnail(
                      Buffer.from(parsed.common.picture[0].data),
                      id,
                    );
                }
                if (!cover && lib.type === "music") {
                  const names = await fs.readdir(path.dirname(file));
                  const candidate = names.find((n) =>
                    /^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(n),
                  );
                  if (candidate) {
                    const resolved = await fs.realpath(
                      path.join(path.dirname(file), candidate),
                    );
                    if (lib.roots.some((root) => isWithin(root, resolved)))
                      cover = await ctx.thumbnail(resolved, id);
                  }
                }
              }
              if (lib.type === "comic") {
                comicArchives.invalidate(file);
                const pageCache = path.resolve(ctx.dataDir, "cache", id);
                if (isWithin(path.resolve(ctx.dataDir, "cache"), pageCache))
                  await fs.rm(pageCache, { recursive: true, force: true });
                const manifest = await comicArchives.manifest(file);
                const pages = manifest.pages;
                metadata = {
                  pageCount: pages.length,
                  comicInfo: manifest.info,
                  comicIndexVersion: 1,
                };
                const coverIndex =
                  Number.isSafeInteger(manifest.info.coverIndex) &&
                  manifest.info.coverIndex! >= 0 &&
                  manifest.info.coverIndex! < pages.length
                    ? manifest.info.coverIndex!
                    : 0;
                if (pages[coverIndex])
                  cover = await ctx.thumbnail(
                    await comicArchives.page(file, coverIndex),
                    id,
                  );
              }
              if (lib.type === "novel" && ext === "epub") {
                const entries = await zipEntries(file);
                const art = entries.find((e) =>
                  /(^|\/)cover[^/]*\.(jpe?g|png|webp)$/i.test(e.fileName),
                );
                if (art)
                  cover = await ctx.thumbnail(
                    await zipRead(file, art.fileName),
                    id,
                  );
              }
            } catch {
              status.errors++;
            }
          }
          if (changed) {
            metadata.indexedVersion = version;
            metadata.resourceVersion = Date.now();
            if (comicDirectory) metadata.pageStamp = pageStamp;
          }
          if (
            changed ||
            old?.path !== canonical ||
            old?.fileIdentity !== fileIdentity ||
            old?.missing
          ) {
            changedIds.add(id);
            if (!old || old.path !== canonical || old.title !== title)
              structural = true;
            ctx.db
              .prepare(
                `INSERT INTO media(id,type,path,folder,title,ext,size,modifiedAt,addedAt,metadata,cover,fileIdentity,changeTimeMs,missing) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET path=excluded.path,folder=excluded.folder,title=excluded.title,size=excluded.size,modifiedAt=excluded.modifiedAt,metadata=excluded.metadata,cover=excluded.cover,fileIdentity=excluded.fileIdentity,changeTimeMs=excluded.changeTimeMs,missing=0`,
              )
              .run(
                id,
                lib.type,
                canonical,
                normalized(path.dirname(file)),
                title,
                ext,
                stat.size,
                Math.trunc(stat.mtimeMs),
                Date.now(),
                JSON.stringify(metadata),
                cover,
                fileIdentity,
                Math.trunc(stat.ctimeMs),
              );
          }
          const membership = ctx.db
            .prepare(
              "INSERT OR IGNORE INTO memberships(libraryId,mediaId) VALUES(?,?)",
            )
            .run(libraryId, id);
          if (membership.changes) {
            changedIds.add(id);
            structural = true;
          }
          if (lib.type === "comic") {
            const sourceRoot = lib.roots
              .filter((root) => isWithin(root, canonical))
              .sort((a, b) => b.length - a.length)[0];
            if (sourceRoot) comicLibrary.autoGroup(id, normalized(sourceRoot));
          }
          if (
            lib.type === "video" &&
            (metadata.videoInfoVersion !== VIDEO_INFO_VERSION ||
              (!cover &&
                (reason === "manual" ||
                  metadata.videoPosterVersion !== metadata.indexedVersion)))
          )
            enqueueVideoInfo(id);
        } catch {
          status.errors++;
        }
        status.processed++;
        emit();
      };
      for (const root of targets) {
        if (control.cancelled) break;
        const rootKey = normalized(root);
        let targetStat;
        try {
          const source = lib.roots.find((s) => isWithin(s, root));
          if (!source) continue;
          await fs.access(source);
          targetStat = await fs.lstat(root);
          if (targetStat.isSymbolicLink()) continue;
        } catch (error: any) {
          if (
            partial &&
            (error?.code === "ENOENT" || error?.code === "ENOTDIR")
          ) {
            const source = lib.roots.find((s) => isWithin(s, root));
            if (
              source &&
              (await fs.stat(source).then(
                (st) => st.isDirectory(),
                () => false,
              ))
            )
              completeRoots.push(root);
          } else {
            status.errors++;
            status.message = `无法同步 ${path.basename(root)}：${error?.code ?? String(error)}`;
          }
          continue;
        }
        if (targetStat.isFile()) {
          if (EXTENSIONS[lib.type].has(path.extname(root).toLowerCase()))
            await indexFile(root);
          completeRoots.push(root);
          continue;
        }
        if (native) {
          try {
            const scanRes = await native.scanDirectoriesAsync({
              roots: [root],
              extensions: [...EXTENSIONS[lib.type]],
              comicMode: lib.type === "comic",
              imageExtensions:
                lib.type === "comic" ? [...EXTENSIONS.image] : [],
              known: knownByPath,
              computeBlake3: false,
              caseInsensitivePaths: process.platform === "win32",
            });
            status.errors += scanRes.errors;
            if (scanRes.incompleteRoots.length > 0) {
              incompleteRoots.add(rootKey);
            }
            for (const entry of scanRes.entries) {
              if (control.cancelled) break;
              await indexFile(entry.path, entry.isDir, entry);
            }
          } catch {
            status.errors++;
            incompleteRoots.add(rootKey);
          }
        } else if (lib.type === "comic") {
          const visitDirectory = async (dir: string) => {
            try {
              const entries = await fs.readdir(dir, { withFileTypes: true });
              if (
                entries.some(
                  (e) =>
                    e.isFile() &&
                    EXTENSIONS.image.has(path.extname(e.name).toLowerCase()),
                )
              )
                await indexFile(dir, true);
            } catch {
              status.errors++;
              incompleteRoots.add(rootKey);
            }
          };
          await visitDirectory(root);
          await walk(
            root,
            async (file, isDir) => {
              if (isDir) await visitDirectory(file);
              else if (EXTENSIONS.comic.has(path.extname(file).toLowerCase()))
                await indexFile(file);
            },
            control,
            () => {
              status.errors++;
              incompleteRoots.add(rootKey);
            },
          );
        } else {
          await walk(
            root,
            async (file, isDir) => {
              if (
                !isDir &&
                EXTENSIONS[lib.type].has(path.extname(file).toLowerCase())
              )
                await indexFile(file);
            },
            control,
            () => {
              status.errors++;
              incompleteRoots.add(rootKey);
            },
          );
        }
        if (!incompleteRoots.has(rootKey)) completeRoots.push(root);
      }
      if (!control.cancelled) {
        const staleIds = new Set<string>();
        for (const row of ctx.db
          .prepare(
            "SELECT m.id,m.path FROM media m JOIN memberships s ON m.id=s.mediaId WHERE s.libraryId=?",
          )
          .all(libraryId) as any[]) {
          if (
            !seen.has(row.path) &&
            completeRoots.some((root) => isWithin(root, row.path))
          ) {
            try {
              await fs.lstat(row.path);
              ctx.db
                .prepare(
                  "DELETE FROM memberships WHERE libraryId=? AND mediaId=?",
                )
                .run(libraryId, row.id);
              const membership = ctx.db
                .prepare("SELECT 1 FROM memberships WHERE mediaId=? LIMIT 1")
                .get(row.id);
              if (!membership) staleIds.add(row.id);
            } catch (error: any) {
              if (error?.code === "ENOENT" || error?.code === "ENOTDIR")
                staleIds.add(row.id);
            }
          }
        }
        await purgeMediaIds([...staleIds]);
      }
      status.status = control.cancelled ? "cancelled" : "done";
    } catch (error) {
      status.status = "error";
      status.message = String(error);
    } finally {
      activeScans.delete(libraryId);
      ctx.publishIndexChange(
        [...changedIds],
        [],
        structural,
        [libraryId],
        [lib.type],
      );
      emit(true);
      if (pendingRescans.delete(libraryId))
        setTimeout(() => void scan(libraryId, "background"), 300).unref();
    }
  }

  function protectedDirectory(target: string) {
    return ctx
      .libraries()
      .some((lib) => lib.roots.some((root) => isWithin(target, root)));
  }

  function assertNotScanning(target: string) {
    for (const lib of ctx.libraries())
      if (
        lib.roots.some((root) => isWithin(root, target)) &&
        activeScans.has(lib.id)
      )
        throw new Error("请等待相关媒体库扫描完成或取消后再操作");
  }

  async function resolveTarget(id: string) {
    const [target] = folders.resolveIds([id]);
    const value = await fs.realpath(target.path);
    const allowed = target.libraryIds.flatMap((libId) => ctx.library(libId).roots);
    if (!allowed.some((root) => isWithin(root, value)))
      throw new Error("文件已不在授权目录内");
    const stat = await fs.stat(value);
    if (target.kind === "folder" && !stat.isDirectory())
      throw new Error("文件夹已不存在");
    if (
      target.kind === "media" &&
      !stat.isFile() &&
      !(target.type === "comic" && stat.isDirectory())
    )
      throw new Error("文件已不存在");
    return { ...target, path: value, stat };
  }

  async function trashTarget(id: string) {
    const target = await resolveTarget(id);
    if (protectedDirectory(target.path))
      throw new Error("来源目录或其父目录不能移到回收站");
    assertNotScanning(target.path);
    return target;
  }

  async function renameTarget(id: string, name: string) {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 240 ||
      /[<>:"/\\|?*\x00-\x1f]/.test(name)
    )
      throw new Error("名称无效");
    const target = await resolveTarget(id);
    if (protectedDirectory(target.path))
      throw new Error("来源目录或其父目录不能重命名");
    assertNotScanning(target.path);
    const file = target.kind === "media" && !target.stat.isDirectory();
    const base = file
      ? path.basename(target.path, path.extname(target.path))
      : path.basename(target.path);
    const ext = file ? path.extname(target.path) : "";
    const nextName = name.trim();
    if (
      file &&
      path.extname(nextName) &&
      path.extname(nextName).toLowerCase() !== ext.toLowerCase()
    )
      throw new Error("不能更改文件扩展名");
    const desired =
      file && !path.extname(nextName) ? `${nextName}${ext}` : nextName;
    if (!base || desired === path.basename(target.path)) return;
    const destination = path.join(path.dirname(target.path), desired);
    if (normalized(destination) === normalized(target.path)) return;
    if (
      await fs.access(destination).then(
        () => true,
        () => false,
      )
    )
      throw new Error("目标名称已存在");
    await fs.rename(target.path, destination);
    let transaction = false;
    try {
      ctx.db.exec("BEGIN IMMEDIATE");
      transaction = true;
      const affected = ctx.db
        .prepare("SELECT id,path,folder,title,ext FROM media")
        .all() as any[];
      for (const row of affected) {
        if (isWithin(target.path, row.path)) {
          const relative = path.relative(target.path, row.path);
          const newPath = normalized(
            relative ? path.join(destination, relative) : destination,
          );
          const oldBase = path.basename(
            row.path,
            row.ext === "folder" ? undefined : path.extname(row.path),
          );
          const newTitle =
            !relative && row.title === oldBase
              ? path.basename(
                  destination,
                  file ? path.extname(destination) : undefined,
                )
              : row.title;
          const stat = await fs.stat(newPath);
          ctx.db
            .prepare(
              "UPDATE media SET path=?,folder=?,title=?,size=?,modifiedAt=?,changeTimeMs=?,missing=0 WHERE id=?",
            )
            .run(
              newPath,
              normalized(path.dirname(newPath)),
              newTitle,
              stat.size,
              Math.trunc(stat.mtimeMs),
              Math.trunc(stat.ctimeMs),
              row.id,
            );
        } else if (isWithin(target.path, row.folder)) {
          const relative = path.relative(target.path, row.folder);
          ctx.db
            .prepare("UPDATE media SET folder=? WHERE id=?")
            .run(normalized(path.join(destination, relative)), row.id);
        }
      }
      ctx.db.exec("COMMIT");
      transaction = false;
    } catch (error) {
      if (transaction) ctx.db.exec("ROLLBACK");
      try {
        await fs.rename(destination, target.path);
      } catch (rollbackError) {
        throw new Error(
          `重命名索引更新失败，且无法恢复原文件名：${String(rollbackError)}`,
        );
      }
      throw error;
    }
    ctx.publishIndexChange(
      (ctx.db.prepare("SELECT id,path FROM media").all() as any[])
        .filter((row) => isWithin(destination, row.path))
        .map((row) => row.id),
      [],
      true,
    );
  }

  async function forgetPaths(paths: string[]) {
    const removed: string[] = [];
    const errors: string[] = [];
    for (const value of [...new Set(paths)]) {
      try {
        try {
          await fs.lstat(value);
          throw new Error("文件仍在原位置，未更新索引");
        } catch (error: any) {
          if (error?.message === "文件仍在原位置，未更新索引") throw error;
          if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR")
            throw error;
        }
        const rows = ctx.db.prepare("SELECT id,path FROM media").all() as any[];
        const matching = rows.filter((entry) =>
          isWithin(normalized(value), normalized(entry.path)),
        );
        await purgeMediaIds(matching.map((row) => row.id));
        removed.push(...matching.map((row) => row.id));
      } catch (error) {
        errors.push(`${path.basename(value)}：${String(error)}`);
      }
    }
    folders.clearAllFolderCaches();
    return { removed, errors };
  }

  return {
    watcherTimers,
    pendingDirtyPaths,
    pendingRescans,
    activeScans,
    scan,
    cancelScan: (id: string) => {
      const active = activeScans.get(id);
      if (active) active.cancelled = true;
    },
    purgeMediaIds,
    setWatcherRefresher: (fn) => {
      refreshWatchers = fn;
    },
    createLibrary: (input) => {
      const id = randomUUID();
      ctx.db
        .prepare("INSERT INTO libraries VALUES(?,?,?,?,?)")
        .run(
          id,
          input.name.trim(),
          input.type,
          JSON.stringify(input.roots),
          Date.now(),
        );
      void refreshWatchers();
      return ctx.library(id);
    },
    addRoots: (id, roots) => {
      if (activeScans.has(id))
        throw new Error("请等待扫描完成或取消后再修改目录");
      const lib = ctx.library(id);
      ctx.db
        .prepare("UPDATE libraries SET roots=? WHERE id=?")
        .run(JSON.stringify([...new Set([...lib.roots, ...roots])]), id);
      folders.clearAllFolderCaches();
      void refreshWatchers();
    },
    removeRoot: (id, root) => {
      if (activeScans.has(id)) throw new Error("请先取消扫描");
      const lib = ctx.library(id);
      const roots = lib.roots.filter((r) => r !== root);
      ctx.db
        .prepare("UPDATE libraries SET roots=? WHERE id=?")
        .run(JSON.stringify(roots), id);
      const orphanIds: string[] = [];
      for (const row of ctx.db
        .prepare(
          "SELECT m.id,m.path FROM media m JOIN memberships s ON m.id=s.mediaId WHERE s.libraryId=?",
        )
        .all(id) as any[])
        if (!roots.some((r) => isWithin(r, row.path)))
          ctx.db
            .prepare("DELETE FROM memberships WHERE libraryId=? AND mediaId=?")
            .run(id, row.id);
      for (const row of ctx.db
        .prepare(
          "SELECT id FROM media WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE memberships.mediaId=media.id)",
        )
        .all() as { id: string }[])
        orphanIds.push(row.id);
      if (orphanIds.length) void purgeMediaIds(orphanIds);
      folders.clearAllFolderCaches();
      void refreshWatchers();
    },
    renameLibrary: (id, name) => {
      if (!name.trim()) throw new Error("请输入媒体库名称");
      ctx.db
        .prepare("UPDATE libraries SET name=? WHERE id=?")
        .run(name.trim().slice(0, 80), id);
    },
    removeLibrary: (id) => {
      if (activeScans.has(id)) throw new Error("请先取消扫描");
      ctx.db.prepare("DELETE FROM libraries WHERE id=?").run(id);
      const orphanIds = (
        ctx.db
          .prepare(
            "SELECT id FROM media WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE memberships.mediaId=media.id)",
          )
          .all() as { id: string }[]
      ).map((row) => row.id);
      if (orphanIds.length) void purgeMediaIds(orphanIds);
      folders.clearAllFolderCaches();
      for (const timer of [watcherTimers.get(id)])
        if (timer) clearTimeout(timer);
      watcherTimers.delete(id);
      void refreshWatchers();
    },
    clearCache: async () => {
      if (activeScans.size) throw new Error("请等待扫描结束后再清理缓存");
      await comicArchives.clear();
      await fs.rm(path.join(ctx.dataDir, "cache"), {
        recursive: true,
        force: true,
      });
      await fs.mkdir(path.join(ctx.dataDir, "cache"), { recursive: true });
      ctx.db
        .prepare(
          "UPDATE media SET cover=NULL,metadata=json_remove(metadata,'$.indexedVersion')",
        )
        .run();
      ctx.db.prepare("UPDATE music_overrides SET originalCover=NULL").run();
    },
    resolvePaths: async (ids) =>
      Promise.all(
        ids.map(async (id) => {
          const target = await resolveTarget(id);
          return {
            id: target.id,
            path: target.path,
            title: target.title,
            kind: target.kind,
            isDirectory: target.stat.isDirectory(),
            type: target.type,
            favorite: target.favorite,
            libraryIds: target.libraryIds,
          };
        }),
      ),
    resolveTrash: async (ids) =>
      Promise.all(
        ids.map(async (id) => {
          const [target] = folders.resolveIds([id]);
          const sourceRoots = target.libraryIds
            .flatMap((libId) => ctx.library(libId).roots)
            .filter((root) => isWithin(root, target.path));
          if (!sourceRoots.length) throw new Error("文件已不在授权目录内");
          let accessible = false;
          for (const root of sourceRoots) {
            try {
              accessible = (await fs.stat(root)).isDirectory();
              if (accessible) break;
            } catch {}
          }
          if (!accessible) throw new Error("来源文件夹不可访问，未清理索引");
          if (protectedDirectory(target.path))
            throw new Error("来源目录或其父目录不能移到回收站");
          assertNotScanning(target.path);
          try {
            await fs.lstat(target.path);
          } catch (error: any) {
            if (error?.code === "ENOENT" || error?.code === "ENOTDIR")
              return {
                id: target.id,
                path: target.path,
                title: target.title,
                kind: target.kind,
                missing: true,
              };
            throw error;
          }
          const checked = await trashTarget(id);
          return {
            id: checked.id,
            path: checked.path,
            title: checked.title,
            kind: checked.kind,
            isDirectory: checked.stat.isDirectory(),
            missing: false,
          };
        }),
      ),
    renameTarget,
    forgetPaths,
    reveal: async (id) => (await resolveTarget(id)).path,
  };
}
