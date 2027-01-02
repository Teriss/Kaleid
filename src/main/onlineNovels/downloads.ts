import { dialog, shell, type BrowserWindow } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import type {
  NovelSourceId,
  OnlineNovelChapterRef,
  OnlineNovelDetails,
  OnlineNovelRef,
} from "../../shared/onlineNovels";
import type { OnlineChangeEvent } from "../../shared/types";
import { folderName, movePath, pruneEmptyFolders } from "../downloadPaths";
import { ChapterRequests, rateLimitDelay } from "./chapterRequests";
import {
  chapterEpub,
  checkResponse,
  hash,
  safeRemote,
  type ChapterBundle,
} from "./content";
import type { NovelSessionAuth } from "./sessionAuth";
import type { NovelSourceRegistry } from "./sourceRegistry";
import type { NovelStore } from "./store";
import {
  atomicWrite,
  bookKey,
  chapterKey,
  coverType,
  errorMessage,
  validateNovelRef,
  type BundleRecord,
  type SavedTask,
} from "./types";

export class NovelDownloadManager {
  private jobs = new Map<string, AbortController>();
  private chapterRequests = new ChapterRequests();
  private pumpTimer?: ReturnType<typeof setTimeout>;
  private builds = new Map<string, Promise<BundleRecord>>();

  constructor(
    private deps: {
      root: string;
      getWindow: () => BrowserWindow | null;
      store: NovelStore;
      registry: NovelSourceRegistry;
      auth: NovelSessionAuth;
      getDetails: (ref: OnlineNovelRef) => Promise<OnlineNovelDetails>;
      isClosed: () => boolean;
      onChanged: (event?: OnlineChangeEvent) => void;
    },
  ) {}

  initializeOnStartup() {
    for (const task of this.deps.store.all<SavedTask>("download"))
      if (["queued", "downloading"].includes(task.state)) {
        task.state = "paused";
        task.retryAt = undefined;
        this.deps.store.set("download", task.id, task);
      }
    void this.migrateDownloadFiles().catch(() => {});
  }

  pauseSourceDownloads(id: NovelSourceId) {
    for (const task of this.deps.store.all<SavedTask>("download"))
      if (
        task.sourceId === id &&
        ["queued", "downloading"].includes(task.state)
      ) {
        this.jobs.get(task.id)?.abort();
        task.state = "paused";
        task.error = undefined;
        this.deps.store.set("download", task.id, task);
      }
  }

  private async readBundle(record: BundleRecord) {
    const data = await fs.readFile(record.file);
    if (data.length !== record.size || hash(data) !== record.hash)
      throw new Error("离线章节损坏或不完整，请重新下载");
    return data;
  }

  private async asset(
    id: NovelSourceId,
    url: string,
    base: string,
    signal?: AbortSignal,
  ) {
    const referer =
      this.deps.registry.sourcesById.get(id)!.meta.assetReferer || base;
    const response = await this.deps.auth.request(id, safeRemote(url, base), {
      signal,
      headers: { Referer: referer },
    });
    const data = new Uint8Array(await response.arrayBuffer());
    checkResponse(
      response.status,
      new TextDecoder().decode(data.slice(0, 3000)),
    );
    if (data.length > 64 * 1024 * 1024 || !data.length)
      throw new Error("资源为空或超过大小限制");
    const detected = await fileTypeFromBuffer(data);
    let type =
      detected?.mime ||
      response.headers.get("content-type")?.split(";")[0] ||
      "application/octet-stream";
    if (/\.woff2?(?:[?#]|$)/i.test(url) && type === "application/octet-stream")
      type = /\.woff2/i.test(url) ? "font/woff2" : "font/woff";
    return { data, type };
  }

  bundle(ref: OnlineNovelChapterRef): Promise<BundleRecord> {
    ref = validateNovelRef(ref);
    const key = chapterKey(ref);
    const pending = this.builds.get(key);
    if (pending) return pending;
    const job = this.buildBundle(ref).finally(() => this.builds.delete(key));
    this.builds.set(key, job);
    return job;
  }

  private async buildBundle(
    ref: OnlineNovelChapterRef,
    signal?: AbortSignal,
  ): Promise<BundleRecord> {
    const key = chapterKey(ref);
    const task = this.deps.store.get<SavedTask>("download", key);
    if (task?.state === "completed" && task.bundle) {
      try {
        await this.readBundle(task.bundle);
        return task.bundle;
      } catch (error) {
        task.state = "failed";
        task.error = errorMessage(error);
        this.deps.store.set("download", key, task);
        this.deps.onChanged({ download: true });
      }
    }
    const cached = this.deps.store.get<BundleRecord>("cache", key);
    if (cached) {
      try {
        await this.readBundle(cached);
        return cached;
      } catch {
        this.deps.store.delete("cache", key);
      }
    }
    const details = await this.deps.getDetails(ref);
    const chapter = details.chapters.find((c) => c.id === ref.chapterId);
    if (!chapter) throw new Error("章节已被移除，请刷新目录");
    const content = await this.chapterRequests.run(
      ref.sourceId,
      () => this.deps.registry.provider(ref.sourceId).chapter(ref.novelId, chapter),
      signal,
    );
    signal?.throwIfAborted();
    const bundle: ChapterBundle = await chapterEpub(content, (url) =>
      this.asset(ref.sourceId, url, content.base, signal),
    );
    signal?.throwIfAborted();
    if (this.deps.isClosed()) throw new Error("服务已关闭");
    const file = path.join(this.deps.root, "cache", `${key}.epub`);
    await atomicWrite(file, bundle.data);
    const record = {
      file,
      hash: hash(bundle.data),
      size: bundle.data.length,
      version: bundle.version,
      requiredFont: bundle.requiredFont,
    };
    this.deps.store.set("cache", key, record);
    return record;
  }

  async downloads() {
    return this.deps.store
      .all<SavedTask>("download")
      .map(({ directory: _d, bundle: _b, retryCount: _r, ...task }) => task);
  }

  async revealDownload(id: string) {
    const task = this.deps.store.get<SavedTask>("download", id);
    if (!task) throw new Error("下载任务不存在");
    if (task.bundle?.file) {
      shell.showItemInFolder(task.bundle.file);
      return;
    }
    const failure = await shell.openPath(task.directory);
    if (failure) throw new Error(failure);
  }

  async downloadDirectory(choose = false) {
    let directory =
      this.deps.store.get<string>("setting", "downloads") ||
      path.join(this.deps.root, "downloads");
    if (choose) {
      const result = await dialog.showOpenDialog(this.deps.getWindow()!, {
        title: "选择小说下载目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (!result.canceled && result.filePaths[0]) {
        directory = result.filePaths[0];
        this.deps.store.set("setting", "downloads", directory);
      }
    }
    return directory;
  }

  private taskFolderOccupants(tasks: SavedTask[]) {
    const occupants = new Map<string, Set<string>>();
    for (const task of tasks) {
      let folder = task.bundle?.file || task.directory;
      while (folder) {
        const key = folder.replace(/\\/g, "/").toLowerCase();
        const ids = occupants.get(key) || new Set<string>();
        ids.add(task.novelId);
        occupants.set(key, ids);
        const parent = path.dirname(folder);
        if (parent === folder) break;
        folder = parent;
      }
    }
    return occupants;
  }

  private novelFolderFor(
    root: string,
    ref: OnlineNovelRef,
    title: string,
    tasks = this.deps.store.all<SavedTask>("download"),
    occupants = this.taskFolderOccupants(tasks),
  ) {
    const base = path.join(
      root,
      folderName(
        this.deps.registry.sourcesById.get(ref.sourceId)?.meta.name,
        "未知来源",
      ),
      folderName(title, bookKey(ref).slice(0, 8)),
    );
    let folder = base;
    for (let index = 2; index < 100; index++) {
      const clash = [
        ...(occupants.get(folder.replace(/\\/g, "/").toLowerCase()) || []),
      ].some((novelId) => novelId !== ref.novelId);
      if (!clash) return folder;
      folder = `${base} (${index})`;
    }
    return folder;
  }

  async enqueue(ref: OnlineNovelRef, chapterIds: string[]) {
    ref = validateNovelRef(ref);
    if (
      !Array.isArray(chapterIds) ||
      chapterIds.length > 10000 ||
      !chapterIds.length
    )
      throw new Error("请选择要下载的章节");
    const details = await this.deps.getDetails(ref);
    const root = await this.downloadDirectory();
    const directory = this.novelFolderFor(root, ref, details.title);
    const chapters = [...new Set(chapterIds)].map((chapterId) => {
      const chapter = details.chapters.find((c) => c.id === chapterId);
      if (!chapter) throw new Error("下载列表包含无效章节");
      return chapter;
    });
    for (const chapter of chapters) {
      const chapterId = chapter.id;
      const id = chapterKey({ ...ref, chapterId });
      const existing = this.deps.store.get<SavedTask>("download", id);
      if (existing) {
        if (existing.state === "failed") this.requeue(existing);
        continue;
      }
      this.deps.store.set("download", id, {
        ...ref,
        chapterId,
        id,
        title: chapter.title,
        novelTitle: details.title,
        state: "queued",
        createdAt: Date.now(),
        directory,
      } satisfies SavedTask);
    }
    this.deps.onChanged({ download: true });
    this.pump();
  }

  private requeue(task: SavedTask) {
    task.state = "queued";
    task.error = undefined;
    task.retryAt = undefined;
    task.retryCount = 0;
    this.deps.store.set("download", task.id, task);
  }

  async retryFailed() {
    const failed = this.deps.store
      .all<SavedTask>("download")
      .filter((task) => task.state === "failed");
    for (const task of failed) this.requeue(task);
    this.deps.onChanged({ download: true });
    this.pump();
    return failed.length;
  }

  getDownloadConcurrency() {
    const saved = Number(
      this.deps.store.get<number>("setting", "download-concurrency"),
    );
    return Number.isInteger(saved) && saved >= 1 && saved <= 5 ? saved : 1;
  }

  setDownloadConcurrency(value: number) {
    if (!Number.isInteger(value) || value < 1 || value > 5)
      throw new Error("并发下载数必须在 1 到 5 之间");
    this.deps.store.set("setting", "download-concurrency", value);
    this.deps.onChanged({ download: true });
    this.pump();
    return value;
  }

  async downloadAction(
    id: string,
    action: "pause" | "resume" | "cancel" | "delete",
  ) {
    if (
      typeof id !== "string" ||
      !["pause", "resume", "cancel", "delete"].includes(action)
    )
      throw new Error("无效下载操作");
    const task = this.deps.store.get<SavedTask>("download", id);
    if (!task) return;
    this.jobs.get(id)?.abort();
    if (action === "delete" || action === "cancel") {
      if (action === "cancel" && task.state === "completed") return;
      if (task.bundle) await fs.rm(task.bundle.file, { force: true });
      this.deps.store.delete("download", id);
      const root = await this.downloadDirectory().catch(() => "");
      await pruneEmptyFolders(task.directory, root).catch(() => {});
    } else {
      if (task.state === "completed") return;
      task.state = action === "pause" ? "paused" : "queued";
      task.error = undefined;
      task.retryAt = undefined;
      task.retryCount = 0;
      this.deps.store.set("download", id, task);
    }
    this.deps.onChanged({ download: true });
    this.pump();
  }

  private pump() {
    if (this.deps.isClosed()) return;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    let nextWake = Infinity;
    for (const task of this.deps.store.all<SavedTask>("download").reverse()) {
      if (this.jobs.size >= this.getDownloadConcurrency()) break;
      if (task.state !== "queued" || this.jobs.has(task.id)) continue;
      if (
        [...this.jobs.keys()].some(
          (id) =>
            this.deps.store.get<SavedTask>("download", id)?.sourceId ===
            task.sourceId,
        )
      )
        continue;
      const readyAt = Math.max(
        task.retryAt || 0,
        this.chapterRequests.availableAt(task.sourceId),
      );
      if (readyAt > Date.now()) {
        nextWake = Math.min(nextWake, readyAt);
        continue;
      }
      const controller = new AbortController();
      this.jobs.set(task.id, controller);
      task.state = "downloading";
      task.retryAt = undefined;
      this.deps.store.set("download", task.id, task);
      this.deps.onChanged({ download: true });
      void this.runDownload(task, controller.signal).finally(() => {
        this.jobs.delete(task.id);
        this.pump();
      });
    }
    if (Number.isFinite(nextWake)) {
      this.pumpTimer = setTimeout(
        () => this.pump(),
        Math.max(1, nextWake - Date.now()),
      );
      this.pumpTimer.unref();
    }
  }

  private downloadFile(task: SavedTask) {
    const stem = folderName(task.title, task.id.slice(0, 8));
    const owned = new Set(
      this.deps.store
        .all<SavedTask>("download")
        .flatMap((other) =>
          other.id !== task.id && other.bundle?.file
            ? [other.bundle.file.toLowerCase()]
            : [],
        ),
    );
    let file = path.join(task.directory, `${stem}.epub`);
    for (let index = 2; owned.has(file.toLowerCase()); index++) {
      if (index > 99) throw new Error("同名章节过多，无法命名下载文件");
      file = path.join(task.directory, `${stem} (${index}).epub`);
    }
    return file;
  }

  private async migrateDownloadFiles() {
    const hashed = /^[0-9a-f]{64}$/;
    const all = this.deps.store.all<SavedTask>("download");
    if (!all.length) return;
    let root: string;
    try {
      root = await this.downloadDirectory();
    } catch {
      return;
    }
    const folders = new Map<string, string>();
    const claimedFolders = new Set<string>();
    const occupants = this.taskFolderOccupants(all);
    const folderFor = (task: SavedTask) => {
      const key = bookKey(task);
      let folder = folders.get(key);
      if (!folder) {
        const base = this.novelFolderFor(
          root,
          task,
          task.novelTitle,
          all,
          occupants,
        );
        folder = base;
        for (let index = 2; claimedFolders.has(folder.toLowerCase()); index++)
          folder = `${base} (${index})`;
        folders.set(key, folder);
        claimedFolders.add(folder.toLowerCase());
      }
      return folder;
    };
    let moved = false;
    for (const task of all) {
      if (task.bundle?.file) continue;
      const directory = folderFor(task);
      if (task.directory === directory) continue;
      task.directory = directory;
      this.deps.store.set("download", task.id, task);
      moved = true;
    }
    const taken = new Set(
      all.flatMap((task) =>
        task.bundle?.file ? [task.bundle.file.toLowerCase()] : [],
      ),
    );
    for (const task of all) {
      const old = task.bundle?.file;
      if (!old || !hashed.test(path.basename(old, ".epub"))) continue;
      const directory = folderFor(task);
      const stem = folderName(task.title, task.id.slice(0, 8));
      let file = path.join(directory, `${stem}.epub`);
      for (let index = 2; taken.has(file.toLowerCase()); index++)
        file = path.join(directory, `${stem} (${index}).epub`);
      taken.delete(old.toLowerCase());
      try {
        await movePath(old, file);
      } catch {
        continue;
      }
      taken.add(file.toLowerCase());
      task.directory = directory;
      task.bundle = { ...task.bundle!, file };
      this.deps.store.set("download", task.id, task);
      moved = true;
    }
    if (moved) this.deps.onChanged({ download: true });
  }

  private async runDownload(task: SavedTask, signal: AbortSignal) {
    try {
      const record = await this.buildBundle(task, signal);
      if (signal.aborted || this.deps.isClosed()) return;
      const data = await this.readBundle(record);
      const file = this.downloadFile(task);
      await atomicWrite(file, data);
      if (signal.aborted || this.deps.isClosed()) {
        await fs.rm(file, { force: true });
        return;
      }
      task.bundle = { ...record, file };
      task.size = record.size;
      task.state = "completed";
      task.error = undefined;
      task.retryAt = undefined;
      task.retryCount = undefined;
      this.deps.store.set("download", task.id, task);
      this.deps.onChanged({ download: true });
    } catch (error) {
      if (!signal.aborted && !this.deps.isClosed()) {
        const delay = rateLimitDelay(error);
        const retry = delay !== undefined && (task.retryCount || 0) < 3;
        task.state = retry ? "queued" : "failed";
        task.retryAt = retry ? Date.now() + delay! : undefined;
        if (retry) task.retryCount = (task.retryCount || 0) + 1;
        task.error = errorMessage(error);
        this.deps.store.set("download", task.id, task);
        this.deps.onChanged({ download: true });
      }
    }
  }

  async resource(request: Request): Promise<Response> {
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD",
      "Content-Type": "application/epub+zip",
    };
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405, headers });
    const url = new URL(request.url);
    const match = /^\/(chapter|cover)\/([a-f0-9]{64})$/.exec(url.pathname);
    if (!match) return new Response(null, { status: 404, headers });
    try {
      if (match[1] === "chapter") {
        const cached = this.deps.store.get<BundleRecord>("cache", match[2]);
        const task = this.deps.store.get<SavedTask>("download", match[2]);
        const record = task?.state === "completed" ? task.bundle : cached;
        if (!record) throw new Error("章节尚未加载");
        const data = await this.readBundle(record);
        return new Response(request.method === "HEAD" ? null : data, {
          headers,
        });
      }
      const cover = this.deps.store.get<{ sourceId: NovelSourceId; url: string }>(
        "cover",
        match[2],
      );
      if (!cover) throw new Error("封面不存在");
      const file = path.join(this.deps.root, "cache", `${match[2]}.cover`);
      let data: Uint8Array;
      let mime: string;
      try {
        data = await fs.readFile(file);
        mime = await coverType(data);
      } catch {
        const asset = await this.asset(
          cover.sourceId,
          cover.url,
          this.deps.registry.sourcesById.get(cover.sourceId)!.meta.url,
        );
        data = asset.data;
        mime = await coverType(data);
        await atomicWrite(file, data);
      }
      return new Response(
        request.method === "HEAD" ? null : Buffer.from(data),
        { headers: { ...headers, "Content-Type": mime } },
      );
    } catch (error) {
      return new Response(errorMessage(error), {
        status: 503,
        headers: { ...headers, "Content-Type": "text/plain;charset=utf-8" },
      });
    }
  }

  async clearCache() {
    for (
      let attempt = 0;
      attempt < 20 && (this.builds.size || this.jobs.size);
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.builds.size || this.jobs.size)
      throw new Error("正在处理小说章节，请完成或暂停下载后再清理缓存");
    await fs.rm(path.join(this.deps.root, "cache"), {
      recursive: true,
      force: true,
    });
    this.deps.store.clear("cache");
  }

  close() {
    clearTimeout(this.pumpTimer);
    this.chapterRequests.close();
    for (const c of this.jobs.values()) c.abort();
  }
}
