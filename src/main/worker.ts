import path from "node:path";
import { ComicArchives } from "./comicArchive";
import { ComicLibrary } from "./comicLibrary";
import { openLibraryDb, type WorkerParentPort } from "./library/db";
import { createFolderService } from "./library/folders";
import { createQueryService } from "./library/query";
import { createScannerService } from "./library/scanner";
import { createWatcherService } from "./library/watcher";
import { createMusicMetadataService } from "./library/musicMetadata";
import { createComicService } from "./library/comics";
import { createTextService } from "./library/text";

const port = (
  process as unknown as {
    parentPort: WorkerParentPort;
  }
).parentPort;

const dataDir = process.env.MEDIA_BROWSER_DATA!;
const ctx = await openLibraryDb(dataDir, port);

const comicArchives = new ComicArchives(
  path.join(dataDir, "cache", "comics"),
  path.join(process.env.MEDIA_BROWSER_COMIC_RUNTIME ?? "", "7z.exe"),
);
const comicLibrary = new ComicLibrary(ctx.db, ctx.item);
await comicLibrary.migrate(dataDir);

const folders = createFolderService(ctx);
const queries = createQueryService(ctx, folders);
const scanner = createScannerService(ctx, folders, comicArchives, comicLibrary);
const watcher = createWatcherService(ctx, scanner);
const musicMetadata = createMusicMetadataService(ctx, folders);
const comics = createComicService(ctx, comicArchives, comicLibrary);
const text = createTextService(ctx, folders, comicArchives);

const handlers: Record<string, (...args: any[]) => any> = {
  backupMusicDatabase: queries.backupMusicDatabase,
  libraries: ctx.libraries,
  statistics: queries.statistics,
  createLibrary: scanner.createLibrary,
  addRoots: scanner.addRoots,
  removeRoot: scanner.removeRoot,
  renameLibrary: scanner.renameLibrary,
  removeLibrary: scanner.removeLibrary,
  scan: (id: string) => {
    void scanner.scan(id);
  },
  reconcile: () => {
    void watcher.reconcileAll();
  },
  cancelScan: scanner.cancelScan,
  item: ctx.item,
  videoFile: queries.videoFile,
  videoSubtitles: queries.videoSubtitles,
  videoPreferences: queries.videoPreferences,
  saveVideoPreferences: queries.saveVideoPreferences,
  videoQueue: queries.videoQueue,
  resolveBrowseLocation: folders.resolveBrowseLocation,
  query: queries.query,
  layoutMetrics: queries.layoutMetrics,
  musicQueueIds: queries.musicQueueIds,
  musicItems: queries.musicItems,
  analyzeLoudness: musicMetadata.analyzeLoudness,
  musicSession: queries.musicSession,
  saveMusicSession: queries.saveMusicSession,
  musicPlaylists: queries.musicPlaylists,
  saveMusicPlaylist: queries.saveMusicPlaylist,
  deleteMusicPlaylist: queries.deleteMusicPlaylist,
  searchMusicMetadata: musicMetadata.searchMusicMetadata,
  applyMusicCandidate: musicMetadata.applyMusicCandidate,
  restoreMusicMetadata: musicMetadata.restoreMusicMetadata,
  resolveIds: folders.resolveIds,
  resolvePaths: scanner.resolvePaths,
  resolveTrash: scanner.resolveTrash,
  renameTarget: scanner.renameTarget,
  forgetPaths: scanner.forgetPaths,
  folders: folders.folders,
  favorite: queries.favorite,
  clearRecent: queries.clearRecent,
  opened: queries.opened,
  saveProgress: queries.saveProgress,
  readText: text.readText,
  lyrics: text.lyrics,
  comicPages: comics.comicPages,
  comicPageMetrics: comics.comicPageMetrics,
  releaseComic: comics.releaseComic,
  comicContext: comics.comicContext,
  comicWorks: comics.comicWorks,
  saveComicWork: comics.saveComicWork,
  deleteComicWork: comics.deleteComicWork,
  saveComicPreferences: comics.saveComicPreferences,
  saveComicBookmark: comics.saveComicBookmark,
  deleteComicBookmark: comics.deleteComicBookmark,
  resource: text.resource,
  reveal: scanner.reveal,
  setVideoCover: queries.setVideoCover,
  settings: queries.settings,
  saveSettings: queries.saveSettings,
  clearCache: scanner.clearCache,
};

port.on(
  "message",
  async ({
    data,
  }: {
    data: {
      id?: number;
      method?: string;
      args?: any[];
      event?: string;
      requestId?: string;
    };
  }) => {
    if (data?.event === "network-response") {
      ctx.handleNetworkResponse(data);
      return;
    }
    try {
      if (!data.method || !Array.isArray(data.args))
        throw new Error("无效操作");
      const fn = handlers[data.method];
      if (!fn) throw new Error("未知操作");
      const result = await fn(...data.args);
      port.postMessage({ id: data.id, result });
    } catch (error) {
      port.postMessage({
        id: data.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);

port.postMessage({ event: "ready" });
void watcher.reconcileAll().catch((error) =>
  console.error("Initial reconciliation failed", error),
);
