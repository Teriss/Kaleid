import { dialog, shell, type BrowserWindow } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type {
  ComicDownloadTask,
  OnlineChapterRef,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../shared/onlineComics";
import type { OnlineChangeEvent } from "../../shared/types";
import {
  claimPath,
  folderName,
  insideFolder,
  movePath,
  pruneEmptyFolders,
} from "../downloadPaths";
import { chapterKey, comicKey, digest, type OnlineComicStore } from "./store";
import { cropThumbnail, parseThumbnail } from "./thumbnails";
import type { ComicSourceRegistry } from "./sourceRegistry";
import { abortable, exists, type Asset, type Download, type Source } from "./types";

export class ComicDownloadManager {
  readonly jobs = new Map<string, AbortController>();
  private running = new Set<string>();
  private runningJobs = new Map<string, Promise<void>>();
  private cacheWrites = 0;
  private resourcePending = new Map<string, Promise<Buffer>>();
  private thumbnailOriginals = new Map<string, Promise<Buffer>>();
  private imageQueue: {
    sourceId: string;
    priority: number;
    run(): Promise<Buffer>;
    resolve(value: Buffer): void;
    reject(error: unknown): void;
  }[] = [];
  private activeImages = new Map<
    string,
    { read: number; background: number }
  >();

  constructor(
    private deps: {
      root: string;
      getWindow: () => BrowserWindow | null;
      store: OnlineComicStore;
      registry: ComicSourceRegistry;
      getDetails: (ref: OnlineComicRef) => Promise<OnlineComicDetails>;
      loadChapter: (ref: OnlineChapterRef) => Promise<any>;
      isClosed: () => boolean;
      onChanged: (event?: OnlineChangeEvent) => void;
    },
  ) {}

  initializeOnStartup() {
    for (const task of this.deps.store.all<Download>("download"))
      if (["queued", "downloading"].includes(task.state)) {
        task.state = "paused";
        this.deps.store.set("download", task.id, task);
      }
    void this.migrateDownloadFolders().catch(() => {});
  }

  private schedule(
    sourceId: string,
    priority: number,
    run: () => Promise<Buffer>,
  ) {
    return new Promise<Buffer>((resolve, reject) => {
      this.imageQueue.push({ sourceId, priority, run, resolve, reject });
      this.pumpImages();
    });
  }

  private pumpImages() {
    this.imageQueue.sort((a, b) => a.priority - b.priority);
    for (let i = 0; i < this.imageQueue.length; ) {
      const task = this.imageQueue[i];
      const active = this.activeImages.get(task.sourceId) || {
        read: 0,
        background: 0,
      };
      const total = [...this.activeImages.values()].reduce(
        (sum, value) => sum + value.read + value.background,
        0,
      );
      if (total >= 8) break;
      if (task.priority > 0 ? active.background >= 2 : active.read >= 4) {
        i++;
        continue;
      }
      this.imageQueue.splice(i, 1);
      const key = task.priority ? "background" : "read";
      active[key]++;
      this.activeImages.set(task.sourceId, active);
      void task
        .run()
        .then(task.resolve, task.reject)
        .finally(() => {
          active[key]--;
          this.pumpImages();
        });
    }
  }

  private thumbnailOriginalKey(source: Source, url: string) {
    return digest(
      JSON.stringify([
        source.hash,
        source.id,
        source.imageEpoch || "",
        source.state.settings,
        url,
      ]),
    );
  }

  private async loadImage(
    asset: Asset,
    priority: number,
    jobId?: string,
    refresh = false,
  ): Promise<Buffer> {
    if (asset.preview) {
      const parsed = parseThumbnail(asset.url);
      const source = await this.deps.registry.ready(asset.sourceId);
      const key = this.thumbnailOriginalKey(source, parsed.url);
      const file = path.join(this.deps.root, "comic-online", "cache", key);
      let buffer: Buffer;
      try {
        buffer = await fs.readFile(file);
      } catch {
        let pending = this.thumbnailOriginals.get(key);
        if (!pending) {
          pending = this.loadImage(
            { ...asset, preview: false, url: parsed.url },
            priority,
            jobId,
            refresh,
          ).then(async (data) => {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, data);
            return data;
          });
          this.thumbnailOriginals.set(key, pending);
        }
        try {
          buffer = await pending;
        } finally {
          if (this.thumbnailOriginals.get(key) === pending)
            this.thumbnailOriginals.delete(key);
        }
      }
      return cropThumbnail(buffer, parsed.crop);
    }
    return this.schedule(asset.sourceId, priority, async () => {
      if (jobId && this.jobs.get(jobId)?.signal.aborted)
        throw new Error("下载已暂停");
      const source = await this.deps.registry.ready(asset.sourceId);
      const result = await this.deps.registry.rpc(source, "image", {
        ...asset,
        priority,
        jobId,
        refresh,
      });
      const buffer = Buffer.from(result);
      await sharp(buffer, { limitInputPixels: 80_000_000 }).metadata();
      return buffer;
    });
  }

  private async trimCache() {
    const directory = path.join(this.deps.root, "comic-online", "cache");
    const entries = await Promise.all(
      (await fs.readdir(directory))
        .filter((name) => /^[a-f0-9]{64}$/.test(name))
        .map(async (name) => {
          try {
            const file = path.join(directory, name);
            const stat = await fs.stat(file);
            return { file, size: stat.size, time: stat.mtimeMs };
          } catch {
            return { file: "", size: 0, time: 0 };
          }
        }),
    );
    let size = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries.sort((a, b) => a.time - b.time)) {
      if (size <= 512 * 1024 * 1024) break;
      if (entry.file) {
        await fs.rm(entry.file, { force: true });
        size -= entry.size;
      }
    }
  }

  async clearCache() {
    const directory = path.join(this.deps.root, "comic-online", "cache");
    const names = await fs
      .readdir(directory)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
    await Promise.all(
      names
        .filter((name) => /^[a-f0-9]{64}$/.test(name))
        .map((name) => fs.rm(path.join(directory, name), { force: true })),
    );
  }

  resource = async (request: Request): Promise<Response> => {
    try {
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, { status: 405 });
      const token = new URL(request.url).pathname.slice(1);
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("无效资源");
      const asset = this.deps.store.get<Asset>("asset", token);
      if (!asset) throw new Error("资源不存在");
      let buffer: Buffer | undefined;
      const cover =
        asset.thumbnail &&
        !asset.preview &&
        this.deps.store.get<string>("downloadCover", comicKey(asset));
      if (cover) {
        try {
          buffer = await fs.readFile(cover);
        } catch {}
      }
      const downloaded =
        !asset.thumbnail &&
        this.deps.store.get<Download>("download", chapterKey(asset));
      if (downloaded && downloaded.pages[asset.index]) {
        const page = downloaded.pages[asset.index];
        try {
          buffer = await fs.readFile(
            path.join(downloaded.directory, page.file),
          );
          if (
            buffer.length !== page.size ||
            digest(buffer.toString("base64")) !== page.hash
          )
            throw new Error("下载文件损坏");
        } catch {
          buffer = undefined;
          if (asset.url.startsWith("offline:"))
            throw new Error("下载文件已丢失或损坏，请重新下载");
        }
      }
      const source = this.deps.registry.sourcesMap.get(asset.sourceId);
      const sourceHash = source
        ? digest(
            JSON.stringify([
              source.hash,
              source.imageEpoch || "",
              source.state.settings,
            ]),
          )
        : "offline";
      const cachePath = path.join(
        this.deps.root,
        "comic-online",
        "cache",
        digest(`${token}:${sourceHash}:${asset.url}`),
      );
      const refreshPreview = !!(
        asset.preview &&
        source?.enabled &&
        new URL(request.url).searchParams.has("retry")
      );
      if (refreshPreview && source) {
        await fs.rm(cachePath, { force: true });
        await fs.rm(
          path.join(
            this.deps.root,
            "comic-online",
            "cache",
            this.thumbnailOriginalKey(source, parseThumbnail(asset.url).url),
          ),
          { force: true },
        );
      }
      if (!buffer) {
        try {
          buffer = await fs.readFile(cachePath);
        } catch {
          let promise = this.resourcePending.get(cachePath);
          if (!promise) {
            promise = this.loadImage(asset, 0, undefined, refreshPreview).then(
              async (data) => {
                await fs.mkdir(path.dirname(cachePath), { recursive: true });
                await fs.writeFile(cachePath, data);
                if (++this.cacheWrites % 50 === 0)
                  void this.trimCache().catch(() => {});
                return data;
              },
            );
            this.resourcePending.set(cachePath, promise);
          }
          try {
            buffer = await promise;
          } finally {
            this.resourcePending.delete(cachePath);
          }
        }
      }
      const metadata = await sharp(buffer).metadata();
      const mime =
        metadata.format === "jpeg"
          ? "image/jpeg"
          : `image/${metadata.format || "png"}`;
      return new Response(
        request.method === "HEAD" ? null : Uint8Array.from(buffer),
        {
          headers: {
            "Content-Type": mime,
            "Content-Length": String(buffer.length),
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
          },
        },
      );
    } catch {
      return new Response(null, {
        status: 502,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
  };

  downloads = async (): Promise<ComicDownloadTask[]> =>
    this.deps.store
      .all<Download>("download")
      .map(({ directory: _directory, pages: _pages, ...task }) => task);

  private async intact(task: Download) {
    if (
      !task.total ||
      task.pages.length !== task.total ||
      task.pages.some((p) => !p)
    )
      return false;
    for (const page of task.pages) {
      try {
        const data = await fs.readFile(path.join(task.directory, page.file));
        if (
          data.length !== page.size ||
          digest(data.toString("base64")) !== page.hash
        )
          return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  revealDownload = async (id: string) => {
    const task = this.deps.store.get<Download>("download", id);
    if (!task) throw new Error("下载任务不存在");
    const folder =
      task.chapterId == null ? task.directory : path.dirname(task.directory);
    const failure = await shell.openPath(folder);
    if (failure) throw new Error(failure);
  };

  downloadDirectory = async (choose = false): Promise<string> => {
    let directory =
      this.deps.store.get<string>("preferences", "downloadDirectory") ||
      path.join(this.deps.root, "comic-online", "downloads");
    if (choose) {
      const result = await dialog.showOpenDialog(this.deps.getWindow()!, {
        title: "漫画下载位置（仅影响新下载）",
        properties: ["openDirectory", "createDirectory"],
      });
      if (!result.canceled) {
        directory = result.filePaths[0];
        this.deps.store.set("preferences", "downloadDirectory", directory);
      }
    }
    return directory;
  };

  private comicFolderFor(
    root: string,
    ref: OnlineComicRef,
    comicTitle: string,
    tasks: Download[],
  ) {
    const base = path.join(
      root,
      folderName(
        this.deps.registry.sourcesMap.get(ref.sourceId)?.meta?.name,
        "未知来源",
      ),
      folderName(comicTitle, comicKey(ref).slice(0, 8)),
    );
    let folder = base;
    for (let index = 2; index < 100; index++) {
      const clash = tasks.some(
        (task) =>
          task.comicId !== ref.comicId && insideFolder(task.directory, folder),
      );
      if (!clash) return folder;
      folder = `${base} (${index})`;
    }
    return folder;
  }

  private async migrateDownloadFolders() {
    const hashed = /^[0-9a-f]{64}$/;
    const tasks = this.deps.store.all<Download>("download");
    const legacy = tasks.filter((task) =>
      hashed.test(path.basename(path.dirname(task.directory))),
    );
    const nested = tasks.filter(
      (task) =>
        task.chapterId == null && path.basename(task.directory) === "正文",
    );
    if (!legacy.length && !nested.length) return;
    let root: string;
    try {
      root = await this.downloadDirectory();
    } catch {
      return;
    }
    const taken = new Set(tasks.map((task) => task.directory.toLowerCase()));
    const folders = new Map<string, string>();
    let moved = false;
    for (const task of legacy) {
      const key = comicKey(task);
      let folder = folders.get(key);
      if (!folder) {
        const base = this.comicFolderFor(root, task, task.comicTitle, tasks);
        folder = base;
        for (let index = 2; [...folders.values()].includes(folder); index++)
          folder = `${base} (${index})`;
        folders.set(key, folder);
      }
      const target =
        task.chapterId == null
          ? claimPath(folder, taken)
          : claimPath(
              path.join(folder, folderName(task.title, task.id.slice(0, 8))),
              taken,
            );
      taken.delete(task.directory.toLowerCase());
      try {
        await movePath(task.directory, target);
      } catch {
        continue;
      }
      task.directory = target;
      this.deps.store.set("download", task.id, task);
      moved = true;
    }
    for (const task of nested) {
      const target = path.dirname(task.directory);
      try {
        const files = await fs.readdir(task.directory);
        for (const file of files)
          if (await exists(path.join(target, file)))
            throw new Error("conflict");
        for (const file of files)
          await fs.rename(
            path.join(task.directory, file),
            path.join(target, file),
          );
        await fs.rmdir(task.directory);
      } catch {
        continue;
      }
      task.directory = target;
      this.deps.store.set("download", task.id, task);
      moved = true;
    }
    if (moved) this.deps.onChanged();
  }

  enqueue = async (ref: OnlineComicRef, chapterIds: (string | null)[]) => {
    if (!Array.isArray(chapterIds) || chapterIds.length > 20000)
      throw new Error("无效下载章节");
    const details = await this.deps.getDetails(ref);
    const root = await this.downloadDirectory();
    const tasks = this.deps.store.all<Download>("download");
    const comicFolder = this.comicFolderFor(root, ref, details.title, tasks);
    const taken = new Set(tasks.map((task) => task.directory.toLowerCase()));
    for (const chapterId of chapterIds) {
      const chapter = details.chapters.find((c) => c.id === chapterId);
      if (!chapter) throw new Error("下载章节不存在");
      const chapterRef = { ...ref, chapterId };
      const id = chapterKey(chapterRef);
      const old = this.deps.store.get<Download>("download", id);
      if (
        old &&
        (["downloading", "queued"].includes(old.state) ||
          (old.state === "completed" && (await this.intact(old))))
      )
        continue;
      this.deps.store.set("download", id, {
        ...chapterRef,
        id,
        title: chapter.title,
        comicTitle: details.title,
        state: "queued",
        done: old?.done || 0,
        total: old?.total || 0,
        createdAt: old?.createdAt || Date.now(),
        directory:
          old?.directory ||
          claimPath(
            chapter.id == null
              ? comicFolder
              : path.join(
                  comicFolder,
                  folderName(chapter.title, id.slice(0, 8)),
                ),
            taken,
          ),
        pages: old?.pages || [],
      });
    }
    this.deps.onChanged();
    this.pumpDownloads();
    if (
      details.cover &&
      !this.deps.store.get("downloadCover", comicKey(ref))
    ) {
      try {
        const response = await this.resource(new Request(details.cover));
        if (response.ok) {
          const file = path.join(
            this.deps.root,
            "comic-online",
            "covers",
            comicKey(ref),
          );
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
          this.deps.store.set("downloadCover", comicKey(ref), file);
        }
      } catch {}
    }
  };

  downloadAction = async (
    id: string,
    action: "pause" | "resume" | "cancel" | "delete",
  ) => {
    const task = this.deps.store.get<Download>("download", id);
    if (!task) throw new Error("下载任务不存在");
    if (action === "cancel" && task.state === "completed") return;
    if (action === "pause") {
      this.jobs.get(id)?.abort();
      task.state = "paused";
      this.deps.store.set("download", id, task);
    } else if (action === "resume") {
      if (task.state === "completed" && (await this.intact(task))) return;
      task.state = "queued";
      task.error = undefined;
      this.deps.store.set("download", id, task);
    } else if (action === "cancel" || action === "delete") {
      this.jobs.get(id)?.abort();
      task.state = "paused";
      this.deps.store.set("download", id, task);
      await this.runningJobs.get(id);
      Object.assign(
        task,
        this.deps.store.get<Download>("download", id) || task,
      );
      const root = await this.downloadDirectory().catch(() => "");
      if (
        action === "cancel" &&
        task.done === task.total &&
        task.total &&
        (await this.intact(task))
      ) {
        task.state = "completed";
        this.deps.store.set("download", id, task);
        this.deps.onChanged();
        return;
      }
      try {
        const files = await fs
          .readdir(task.directory)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          });
        const ownedFiles = new Set(
          (task.pages || [])
            .map((page) => page?.file)
            .filter(
              (file): file is string =>
                typeof file === "string" &&
                file.length > 0 &&
                path.basename(file) === file,
            ),
        );
        for (const file of files.filter(
          (file) =>
            /^\d{6,}\.image(?:\.part)?$/.test(file) ||
            ownedFiles.has(file) ||
            (ownedFiles.size > 0 &&
              /^cover\.(?:webp|jpe?g|png|gif|avif)$/i.test(file)),
        ))
          await fs.rm(path.join(task.directory, file), { force: true });
        await fs.rmdir(task.directory).catch((e: any) => {
          if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e;
        });
        this.deps.store.delete("download", id);
        await pruneEmptyFolders(path.dirname(task.directory), root).catch(
          () => {},
        );
      } catch (error) {
        task.state = "failed";
        task.error = `删除失败：${String(error)}`;
        this.deps.store.set("download", id, task);
        throw error;
      }
    } else throw new Error("未知下载操作");
    this.deps.onChanged();
    this.pumpDownloads();
  };

  private pumpDownloads() {
    if (this.deps.isClosed()) return;
    for (const task of this.deps.store.all<Download>("download")) {
      if (this.running.size >= 2) break;
      if (task.state !== "queued" || this.running.has(task.id)) continue;
      this.running.add(task.id);
      const controller = new AbortController();
      this.jobs.set(task.id, controller);
      const promise = this.download(task, controller.signal).finally(() => {
        this.running.delete(task.id);
        this.jobs.delete(task.id);
        this.runningJobs.delete(task.id);
        this.pumpDownloads();
      });
      this.runningJobs.set(task.id, promise);
    }
  }

  private async download(task: Download, signal: AbortSignal) {
    const active = () =>
      !this.deps.isClosed() &&
      !signal.aborted &&
      this.deps.store.get<Download>("download", task.id)?.state ===
        "downloading";
    task.state = "downloading";
    this.deps.store.set("download", task.id, task);
    this.deps.onChanged();
    try {
      const result = await abortable(this.deps.loadChapter(task), signal);
      if (!active()) return;
      if (
        !Array.isArray(result?.images) ||
        !result.images.length ||
        result.images.some((x: any) => typeof x !== "string")
      )
        throw new Error("章节没有有效图片");
      const urls: string[] = result.images;
      task.total = urls.length;
      await fs.mkdir(task.directory, { recursive: true });
      for (const file of await fs.readdir(task.directory)) {
        if (/^\d{6,}\.image\.part$/.test(file))
          await fs.rm(path.join(task.directory, file), { force: true });
      }
      for (let index = 0; index < urls.length; index++) {
        if (!active()) return;
        const old = task.pages[index];
        if (old) {
          try {
            const data = await fs.readFile(path.join(task.directory, old.file));
            if (
              data.length === old.size &&
              digest(data.toString("base64")) === old.hash
            )
              continue;
          } catch {}
        }
        let buffer: Buffer | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (!active()) return;
          try {
            buffer = await this.loadImage(
              {
                sourceId: task.sourceId,
                comicId: task.comicId,
                chapterId: task.chapterId,
                index,
                url: urls[index],
                thumbnail: false,
              },
              1,
              task.id,
            );
            break;
          } catch (error) {
            if (attempt === 2 || !active()) throw error;
            const fresh = await abortable(this.deps.loadChapter(task), signal);
            if (fresh.images?.[index]) urls[index] = fresh.images[index];
          }
        }
        if (!active() || !buffer) return;
        const file = `${String(index + 1).padStart(6, "0")}.image`;
        const temp = path.join(task.directory, `${file}.part`);
        try {
          await fs.writeFile(temp, buffer);
          if (!active()) return;
          await fs.rename(temp, path.join(task.directory, file));
        } finally {
          await fs.rm(temp, { force: true }).catch(() => {});
        }
        task.pages[index] = {
          file,
          size: buffer.length,
          hash: digest(buffer.toString("base64")),
        };
        task.done = task.pages.filter(Boolean).length;
        if (!active()) return;
        this.deps.store.set("download", task.id, task);
        this.deps.onChanged({ download: true });
      }
      if (!active()) return;
      task.pages = task.pages.slice(0, urls.length);
      task.done = task.total;
      task.state = "completed";
      task.error = undefined;
      this.deps.store.set("download", task.id, task);
      this.deps.onChanged();
    } catch (error) {
      if (active()) {
        task.state = "failed";
        task.error = String(error);
        this.deps.store.set("download", task.id, task);
        this.deps.onChanged();
      }
    }
  }

  close() {
    for (const controller of this.jobs.values()) controller.abort();
  }
}
