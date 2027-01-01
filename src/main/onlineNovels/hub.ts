import { dialog, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { unzipSync, strFromU8 } from "fflate";
import type { MediaItem, Progress } from "../../shared/types";
import type {
  NovelBookmark,
  NovelExportQuote,
  NovelFollowState,
  NovelHubList,
  NovelReaderState,
  NovelSearchPage,
  NovelSourceId,
  OnlineNovel,
  OnlineNovelChapterRef,
  OnlineNovelDetails,
  OnlineNovelRef,
} from "../../shared/onlineNovels";
import { hash } from "./content";
import type { NovelStore } from "./store";
import type { NovelSourceRegistry } from "./sourceRegistry";
import {
  atomicWrite,
  bookKey,
  chapterKey,
  errorMessage,
  validateNovelPage,
  validateNovelRef,
  type BundleRecord,
  type ProgressRecord,
  type SavedNovel,
  type SavedTask,
} from "./types";

export class NovelHubController {
  private detailRequests = new Map<string, Promise<SavedNovel>>();

  constructor(
    private deps: {
      getWindow: () => BrowserWindow | null;
      store: NovelStore;
      registry: NovelSourceRegistry;
      isClosed: () => boolean;
      onChanged: () => void;
      getBundle: (ref: OnlineNovelChapterRef) => Promise<BundleRecord>;
    },
  ) {}

  private present<T extends OnlineNovel>(novel: T): T {
    const copy = { ...novel };
    if (copy.cover && !copy.cover.startsWith("media:")) {
      const id = hash(copy.cover);
      this.deps.store.set("cover", id, {
        sourceId: copy.sourceId,
        url: copy.cover,
      });
      copy.cover = `media://novel/cover/${id}`;
    }
    return copy;
  }

  private cacheSummary(novel: OnlineNovel) {
    this.deps.store.set("summary", bookKey(novel), novel);
  }

  async search(id: NovelSourceId, keyword: string, page: number) {
    if (typeof keyword !== "string" || !keyword.trim() || keyword.length > 300)
      throw new Error("请输入搜索内容");
    validateNovelPage(page);
    if (
      !this.deps.registry.sourcesById.get(this.deps.registry.source(id))!.meta
        .capabilities.search
    )
      throw new Error("此小说源不支持搜索");
    const result = (await this.deps.registry
      .provider(id)
      .search(keyword.trim(), page)) as NovelSearchPage;
    result.novels.forEach((n) => this.cacheSummary(n));
    return { ...result, novels: result.novels.map((n) => this.present(n)) };
  }

  async discover(id: NovelSourceId, kind: "latest" | "popular", page: number) {
    validateNovelPage(page);
    if (!["latest", "popular"].includes(kind)) throw new Error("无效发现栏目");
    if (
      !this.deps.registry.sourcesById.get(this.deps.registry.source(id))!.meta
        .capabilities[kind]
    )
      throw new Error(
        `此小说源不支持${kind === "latest" ? "最近更新" : "热门作品"}`,
      );
    const result = (await this.deps.registry
      .provider(id)
      .discover(kind, page)) as NovelSearchPage;
    result.novels.forEach((n) => this.cacheSummary(n));
    return { ...result, novels: result.novels.map((n) => this.present(n)) };
  }

  private fetchDetails(ref: OnlineNovelRef): Promise<SavedNovel> {
    const key = bookKey(ref);
    const pending = this.detailRequests.get(key);
    if (pending) return pending;
    const request = (async () => {
      const fetched = await this.deps.registry
        .provider(ref.sourceId)
        .details(ref.novelId);
      if (this.deps.isClosed()) throw new Error("服务已关闭");
      const saved = this.deps.store.get<SavedNovel>("book", key);
      for (const chapter of fetched.chapters) {
        const old = saved?.chapters.find((c) => c.id === chapter.id);
        if (
          old &&
          ((old.revision &&
            chapter.revision &&
            old.revision !== chapter.revision) ||
            (saved?.updatedAt &&
              fetched.updatedAt &&
              saved.updatedAt !== fetched.updatedAt))
        )
          this.deps.store.delete(
            "cache",
            chapterKey({ ...ref, chapterId: chapter.id }),
          );
      }
      const record = { ...saved, ...fetched };
      this.deps.store.set("book", key, record);
      this.cacheSummary(record);
      return record;
    })().finally(() => this.detailRequests.delete(key));
    this.detailRequests.set(key, request);
    return request;
  }

  async details(
    ref: OnlineNovelRef,
    refresh = false,
  ): Promise<OnlineNovelDetails> {
    ref = validateNovelRef(ref);
    let saved = this.deps.store.get<SavedNovel>("book", bookKey(ref));
    let offline = false;
    let refreshError: string | undefined;
    if (!saved || refresh) {
      try {
        saved = await this.fetchDetails(ref);
      } catch (error) {
        if (!saved) throw error;
        offline = true;
        refreshError = errorMessage(error);
      }
    }
    const tasks = this.deps.store.all<SavedTask>("download");
    const downloaded = new Set(
      tasks.filter((task) => task.state === "completed").map((task) => task.id),
    );
    return this.present({
      ...saved!,
      offline,
      refreshError,
      favorite: Boolean(this.deps.store.get("shelf", bookKey(ref))),
      chapters: saved!.chapters.map((c) => ({
        ...c,
        progress: this.deps.store.get<ProgressRecord>(
          "progress",
          chapterKey({ ...ref, chapterId: c.id }),
        )?.progress,
        downloaded: downloaded.has(chapterKey({ ...ref, chapterId: c.id })),
      })),
    });
  }

  async library(section: NovelHubList | "history" | "downloads") {
    if (
      !["shelf", "readLater", "following", "history", "downloads"].includes(
        section,
      )
    )
      throw new Error("无效书架栏目");
    const refs =
      section === "downloads"
        ? this.deps.store
            .all<SavedTask>("download")
            .filter((t) => t.state === "completed")
        : this.deps.store.all<OnlineNovelRef>(section);
    const seen = new Set<string>();
    const novels = refs.flatMap((ref) => {
      const key = bookKey(ref);
      if (seen.has(key)) return [];
      seen.add(key);
      const novel =
        this.deps.store.get<OnlineNovel>("summary", key) ||
        this.deps.store.get<SavedNovel>("book", key);
      return novel
        ? [
            this.present({
              ...novel,
              favorite: Boolean(this.deps.store.get("shelf", key)),
            }),
          ]
        : [];
    });
    return section === "history"
      ? novels.sort(
          (a, b) =>
            ((b as SavedNovel).openedAt || 0) -
            ((a as SavedNovel).openedAt || 0),
        )
      : novels;
  }

  async removeHistory(ref?: OnlineNovelRef) {
    const refs = ref
      ? [validateNovelRef(ref)]
      : this.deps.store.all<OnlineNovelRef>("history");
    for (const item of refs) {
      const key = bookKey(item);
      this.deps.store.delete("history", key);
      const saved = this.deps.store.get<SavedNovel>("book", key);
      if (saved?.openedAt) {
        delete saved.openedAt;
        this.deps.store.set("book", key, saved);
      }
    }
    if (!ref) this.deps.store.clear("history");
    this.deps.onChanged();
  }

  async hubSet(list: NovelHubList, ref: OnlineNovelRef, value: boolean) {
    ref = validateNovelRef(ref);
    if (
      !["shelf", "readLater", "following"].includes(list) ||
      typeof value !== "boolean"
    )
      throw new Error("无效书架操作");
    const key = bookKey(ref);
    if (value) {
      const details = await this.details(ref);
      if (list === "following") {
        if (!this.deps.store.get(list, key))
          this.deps.store.set(list, key, {
            ...ref,
            baseline: details.chapters.map((c) => c.id),
            newChapterIds: [],
          } satisfies NovelFollowState);
      } else this.deps.store.set(list, key, { ...ref });
    } else this.deps.store.delete(list, key);
    this.deps.onChanged();
  }

  async following() {
    return this.deps.store.all<NovelFollowState>("following");
  }

  async checkFollowing(ref?: OnlineNovelRef) {
    if (ref) ref = validateNovelRef(ref);
    const states = await this.following();
    for (const state of states) {
      if (ref && bookKey(state) !== bookKey(ref)) continue;
      try {
        const details = await this.details(state, true);
        if (details.refreshError) throw new Error(details.refreshError);
        state.newChapterIds = [
          ...new Set([
            ...state.newChapterIds,
            ...details.chapters
              .filter((c) => !state.baseline.includes(c.id))
              .map((c) => c.id),
          ]),
        ];
        state.baseline = details.chapters.map((c) => c.id);
        state.error = undefined;
        state.checkedAt = Date.now();
      } catch (error) {
        state.error = errorMessage(error);
      }
      this.deps.store.set("following", bookKey(state), state);
    }
    this.deps.onChanged();
    return states;
  }

  private bookmarks(ref: OnlineNovelRef) {
    return this.deps.store
      .all<NovelBookmark>("bookmark")
      .filter((b) => bookKey(b) === bookKey(ref));
  }

  async reader(ref: OnlineNovelChapterRef): Promise<NovelReaderState> {
    ref = validateNovelRef(ref);
    const details = await this.details(ref);
    const bundle = await this.deps.getBundle(ref);
    const key = bookKey(ref);
    const chapter = details.chapters.find((c) => c.id === ref.chapterId)!;
    const stored = this.deps.store.get<ProgressRecord>(
      "progress",
      chapterKey(ref),
    );
    const changed =
      stored?.version !== undefined && stored.version !== bundle.version;
    const progress = changed
      ? { ...stored.progress, cfi: undefined }
      : stored?.progress;
    const saved = this.deps.store.get<SavedNovel>("book", key)!;
    saved.lastChapterId = ref.chapterId;
    saved.openedAt = Date.now();
    this.deps.store.set("book", key, saved);
    this.deps.store.set("history", key, { ...ref });
    const follow = this.deps.store.get<NovelFollowState>("following", key);
    if (follow) {
      follow.newChapterIds = follow.newChapterIds.filter(
        (id) => id !== ref.chapterId,
      );
      this.deps.store.set("following", key, follow);
    }
    this.deps.onChanged();
    const item: MediaItem = {
      id: `novel-online:${chapterKey(ref)}`,
      type: "novel",
      title: `${details.title} · ${chapter.title}`,
      path: "",
      folder: "",
      ext: "epub",
      size: bundle.size,
      modifiedAt: bundle.version,
      resourceVersion: bundle.version,
      addedAt: 0,
      favorite: Boolean(details.favorite),
      missing: false,
      libraryIds: [],
      cover: details.cover,
      remoteCover: details.cover,
      onlineNovelRef: { ...ref },
      novelRequiredFont: bundle.requiredFont,
      progress,
    };
    return {
      item,
      details,
      bookmarks: this.bookmarks(ref),
      notice: changed ? "章节内容已更新，已尝试恢复最近的阅读位置" : undefined,
    };
  }

  async saveProgress(
    ref: OnlineNovelChapterRef,
    progress: Progress,
    version?: number,
  ) {
    ref = validateNovelRef(ref);
    if (
      !progress ||
      typeof progress !== "object" ||
      JSON.stringify(progress).length > 16000
    )
      throw new Error("无效进度");
    const clean: Progress = {};
    for (const field of [
      "scroll",
      "position",
      "duration",
      "page",
      "textOffset",
    ] as const)
      if (
        typeof progress[field] === "number" &&
        Number.isFinite(progress[field]) &&
        progress[field]! >= 0
      )
        clean[field] = progress[field];
    for (const field of ["cfi", "href"] as const)
      if (
        typeof progress[field] === "string" &&
        progress[field]!.length <= 4096
      )
        clean[field] = progress[field];
    clean.completed = Boolean(progress.completed);
    this.deps.store.set("progress", chapterKey(ref), {
      progress: clean,
      version,
    });
  }

  async bookmark(ref: OnlineNovelChapterRef, progress: Progress) {
    ref = validateNovelRef(ref);
    if (!progress || JSON.stringify(progress).length > 16000)
      throw new Error("无效书签");
    const details = await this.details(ref);
    const id = randomUUID();
    this.deps.store.set("bookmark", id, {
      ...ref,
      id,
      title:
        details.chapters.find((c) => c.id === ref.chapterId)?.title || "书签",
      progress,
      createdAt: Date.now(),
    });
    this.deps.onChanged();
    return this.bookmarks(ref);
  }

  async deleteBookmark(ref: OnlineNovelRef, id: string) {
    ref = validateNovelRef(ref);
    if (typeof id !== "string") throw new Error("无效书签");
    const record = this.deps.store.get<NovelBookmark>("bookmark", id);
    if (record && bookKey(record) === bookKey(ref))
      this.deps.store.delete("bookmark", id);
    this.deps.onChanged();
    return this.bookmarks(ref);
  }

  async exportQuote(ref: OnlineNovelRef) {
    ref = validateNovelRef(ref);
    for (const old of this.deps.store.all<NovelExportQuote>("quote"))
      if (old.expiresAt < Date.now()) this.deps.store.delete("quote", old.id);
    const source = await this.deps.registry.scriptRuntime(ref.sourceId);
    if (!source.meta.capabilities.exportEpub)
      throw new Error("此源不支持原生 EPUB 导出");
    const details = await this.details(ref, true);
    if (details.refreshError) throw new Error(details.refreshError);
    if (!details.canExport)
      throw new Error("[permission] 当前账号没有原生 EPUB 下载权限");
    const quote: NovelExportQuote = {
      ...ref,
      id: randomUUID(),
      title: details.title,
      cost: details.exportCost || 0,
      expiresAt: Date.now() + 120000,
    };
    this.deps.store.set("quote", quote.id, quote);
    return quote;
  }

  async exportEpub(quoteId: string) {
    const quote = this.deps.store.get<NovelExportQuote>("quote", quoteId);
    if (!quote || quote.expiresAt < Date.now())
      throw new Error("下载报价已过期，请重新确认");
    this.deps.store.delete("quote", quoteId);
    const details = await this.details(quote, true);
    if (
      details.refreshError ||
      !details.canExport ||
      details.exportCost !== quote.cost
    )
      throw new Error("下载费用或权限发生变化，请重新确认");
    const result = await dialog.showSaveDialog(this.deps.getWindow()!, {
      title: "保存源站原生 EPUB",
      defaultPath: `${quote.title.replace(/[<>:"/\\|?*]/g, "_")}.epub`,
      filters: [{ name: "EPUB", extensions: ["epub"] }],
    });
    if (result.canceled || !result.filePath) return null;
    const current = await this.details(quote, true);
    if (
      quote.expiresAt < Date.now() ||
      current.refreshError ||
      !current.canExport ||
      current.exportCost !== quote.cost
    )
      throw new Error("下载费用、权限或报价有效期发生变化，请重新确认");
    const source = await this.deps.registry.scriptRuntime(quote.sourceId);
    const downloaded = await source.runtime.call("downloadEpub", [
      quote.novelId,
    ]);
    const data =
      downloaded instanceof ArrayBuffer
        ? new Uint8Array(downloaded)
        : new Uint8Array(downloaded);
    if (!data.length) throw new Error("源站返回了空 EPUB");
    let validEpub = false;
    try {
      const archive = unzipSync(data, {
        filter: (entry) =>
          entry.name === "mimetype" || entry.name === "META-INF/container.xml",
      });
      validEpub = Boolean(
        archive["META-INF/container.xml"] &&
          archive.mimetype &&
          strFromU8(archive.mimetype).trim() === "application/epub+zip",
      );
    } catch {}
    if (!validEpub)
      throw new Error("源站未返回有效 EPUB，若已扣费请先检查站点记录再重试");
    await atomicWrite(result.filePath, data);
    return result.filePath;
  }
}
