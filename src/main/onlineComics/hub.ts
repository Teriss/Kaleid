import path from "node:path";
import type {
  ComicFollowState,
  ComicHubList,
  ComicHubRef,
  ComicPageLoadOptions,
  ComicPageSeek,
  ComicSearchPage,
  ComicTagTarget,
  ComicThumbnailPage,
  OnlineChapterRef,
  OnlineComic,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../shared/onlineComics";
import type { ComicBookmark, Progress } from "../../shared/types";
import { comicSections } from "./normalize";
import { chapterKey, comicKey, digest, type OnlineComicStore } from "./store";
import { ComicTagTranslations } from "./tagTranslations";
import type { ComicSourceRegistry } from "./sourceRegistry";
import {
  chapterCheck,
  chapters,
  clean,
  refCheck,
  type Asset,
  type Download,
  type FollowRecord,
  type HubRecord,
  type SavedComic,
  type Source,
} from "./types";

export class ComicHubController {
  private readonly tagTranslations: ComicTagTranslations;
  private comicInfo = new WeakMap<
    Source,
    { token: string; comicId: string; pending: boolean; result: Promise<any> }
  >();
  private chapterTails = new Map<string, Promise<unknown>>();
  private thumbnailRequests = new Map<string, Promise<ComicThumbnailPage>>();
  readonly backgroundSources = new Set<string>();
  private followStartupTimer?: ReturnType<typeof setTimeout>;
  private sessions = new Map<string, string>();

  constructor(
    private deps: {
      here: string;
      store: OnlineComicStore;
      registry: ComicSourceRegistry;
      onChanged: () => void;
    },
  ) {
    this.tagTranslations = new ComicTagTranslations(
      path.resolve(this.deps.here, "../../vendor/venera/tags.json"),
    );
    this.followStartupTimer = setTimeout(() => {
      void this.checkFollowing().catch(() => {});
    }, 15000);
  }

  onUnloadSource(source: Source) {
    this.comicInfo.delete(source);
  }

  assetURL = (asset: Asset) => {
    const token = digest(
      JSON.stringify([
        asset.sourceId,
        asset.comicId,
        asset.chapterId,
        asset.index,
        asset.thumbnail ? asset.url : "page",
        ...(asset.preview ? ["preview"] : []),
      ]),
    );
    this.deps.store.set("asset", token, asset);
    return `media://comic/${token}`;
  };

  private loadComicInfo(source: Source, comicId: string, refresh = false) {
    const previous = this.comicInfo.get(source);
    if (
      previous &&
      previous.token === source.token &&
      previous.comicId === comicId &&
      (!refresh || previous.pending)
    )
      return previous.result;

    const entry = {
      token: source.token!,
      comicId,
      pending: true,
      result: this.deps.registry.rpc(source, "call", "comic.loadInfo", [
        comicId,
      ]),
    };
    this.comicInfo.set(source, entry);
    entry.result = entry.result.then(
      (raw) => {
        entry.pending = false;
        if (source.token === entry.token) this.comicInfo.set(source, entry);
        return raw;
      },
      (error) => {
        if (this.comicInfo.get(source) === entry) this.comicInfo.delete(source);
        throw error;
      },
    );
    return entry.result;
  }

  private validateSeek(seek?: ComicPageSeek): ComicPageSeek | undefined {
    if (!seek) return undefined;
    if (
      (seek.kind !== "seek" && seek.kind !== "jump") ||
      typeof seek.value !== "string" ||
      seek.value.length === 0 ||
      seek.value.length > 32 ||
      !/^[0-9a-zA-Z-]+$/.test(seek.value)
    )
      throw new Error("无效定位参数");
    return { kind: seek.kind, value: seek.value };
  }

  private async paged(
    id: string,
    base: string,
    args: any[],
    page: number,
    next?: string | null,
    extra?: ComicPageLoadOptions,
  ) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000)
      throw new Error("无效页码");
    const s = await this.deps.registry.ready(id);
    const numbered = await this.deps.registry.rpc(s, "has", `${base}.load`);
    const cursorBased = !numbered;
    const seekable =
      cursorBased && base === "search" && s.meta.key === "ehentai";
    const seek = this.validateSeek(extra?.seek);
    if (cursorBased && extra?.cursorOnly && next && s.meta.key === "ehentai") {
      const raw = await this.deps.registry.rpc(
        s,
        "call",
        "__ehentaiAdvanceCursor",
        [next],
      );
      return {
        comics: [],
        sections: [],
        next: raw?.next ?? null,
        cursorBased: true,
        seekable,
      };
    }
    if (seek) {
      if (!seekable) throw new Error("当前漫画源不支持按日期或时间偏移定位");
      const raw = await this.deps.registry.rpc(s, "call", "__ehentaiWithSeek", [
        seek,
        `${base}.loadNext`,
        [...args, seek.kind === "jump" ? (next ?? null) : null],
      ]);
      return await this.page(id, raw, { cursorBased: true, seekable: true });
    }
    return await this.page(
      id,
      await this.deps.registry.rpc(
        s,
        "call",
        `${base}.${numbered ? "load" : "loadNext"}`,
        [...args, numbered ? page : (next ?? null)],
      ),
      { cursorBased, seekable },
    );
  }

  search = async (
    id: string,
    keyword: string,
    options: unknown[],
    page: number,
    next?: string | null,
    extra?: ComicPageLoadOptions,
  ) =>
    this.paged(
      id,
      "search",
      [String(keyword).slice(0, 4096), options],
      page,
      next,
      extra,
    );

  explore = async (
    id: string,
    index: number,
    page: number,
    next?: string | null,
    extra?: ComicPageLoadOptions,
  ) => {
    const s = await this.deps.registry.ready(id);
    if (!Number.isInteger(index) || !s.meta.explore[index])
      throw new Error("未知探索栏目");
    const type = s.meta.explore[index].type;
    const numbered = await this.deps.registry.rpc(
      s,
      "evaluate",
      `typeof __source.explore[${index}].load==='function'`,
    );
    const cursorBased =
      !numbered && type !== "mixed" && type !== "singlePageWithMultiPart";
    const seekable =
      cursorBased &&
      s.meta.key === "ehentai" &&
      String(s.meta.explore[index].title || "").toLowerCase() !== "eh popular";
    const seek = this.validateSeek(extra?.seek);
    if (cursorBased && extra?.cursorOnly && next && s.meta.key === "ehentai") {
      const raw = await this.deps.registry.rpc(
        s,
        "call",
        "__ehentaiAdvanceCursor",
        [next],
      );
      return {
        comics: [],
        sections: [],
        next: raw?.next ?? null,
        cursorBased: true,
        seekable,
      };
    }
    if (seek) {
      if (!seekable) throw new Error("当前栏目不支持按日期或时间偏移定位");
      const raw = await this.deps.registry.rpc(
        s,
        "call",
        "__ehentaiExploreSeek",
        [index, seek.kind === "jump" ? (next ?? null) : null, seek],
      );
      return await this.page(id, raw, { cursorBased: true, seekable: true });
    }
    const argument =
      type === "singlePageWithMultiPart"
        ? null
        : type === "mixed"
          ? page - 1
          : numbered
            ? page
            : (next ?? null);
    const result = await this.page(
      id,
      await this.deps.registry.rpc(
        s,
        "evaluate",
        `__source.explore[${index}].${numbered ? "load" : "loadNext"}(${JSON.stringify(argument)})`,
      ),
      { cursorBased, seekable },
    );
    return type === "singlePageWithMultiPart"
      ? {
          ...result,
          maxPage: 1,
          next: null,
          cursorBased: false,
          seekable: false,
        }
      : result;
  };

  category = async (
    id: string,
    category: string,
    param: any,
    options: unknown[],
    page: number,
    next?: string | null,
  ) => this.paged(id, "categoryComics", [category, param, options], page, next);

  categories = async (id: string) => {
    const s = await this.deps.registry.ready(id);
    return clean(
      await this.deps.registry.rpc(
        s,
        "evaluate",
        "(async()=>{let c=__source.category;if(!c)return null;return {...c,parts:await Promise.all((c.parts||[]).map(async p=>({...p,items:p.type==='dynamic'?await p.loader():null})))}})()",
      ),
    );
  };

  ranking = async (
    id: string,
    option: string,
    page: number,
    next?: string | null,
  ) => {
    const s = await this.deps.registry.ready(id);
    const numbered = await this.deps.registry.rpc(
      s,
      "has",
      "categoryComics.ranking.load",
    );
    return await this.page(
      id,
      await this.deps.registry.rpc(
        s,
        "call",
        numbered
          ? "categoryComics.ranking.load"
          : "categoryComics.ranking.loadWithNext",
        [option, numbered ? page : (next ?? null)],
      ),
      { cursorBased: !numbered, seekable: false },
    );
  };

  private comic(id: string, raw: any): OnlineComic {
    const comicId = String(raw.id ?? raw.comicId);
    const comic: OnlineComic = {
      sourceId: id,
      comicId,
      title: String(raw.title || "未命名漫画"),
      subtitle: raw.subtitle || raw.subTitle,
      description: raw.description,
      tags: clean(raw.tags),
      favoriteId: raw.favoriteId,
      maxPage: typeof raw.maxPage === "number" ? raw.maxPage : undefined,
      stars: typeof raw.stars === "number" ? raw.stars : undefined,
      uploadTime:
        typeof raw.uploadTime === "string" ? raw.uploadTime : undefined,
      cover: "",
    };
    if (raw.cover)
      comic.cover = this.assetURL({
        sourceId: id,
        comicId: comic.comicId,
        chapterId: null,
        index: 0,
        url: raw.cover,
        thumbnail: true,
      });
    if (raw.favoriteId != null)
      this.deps.store.set("favoriteId", comicKey(comic), raw.favoriteId);
    return comic;
  }

  private async page(
    id: string,
    raw: any,
    meta?: { cursorBased?: boolean; seekable?: boolean },
  ): Promise<ComicSearchPage> {
    const source = this.deps.registry.sourcesMap.get(id);
    const sections = comicSections(raw).map((section) => ({
      ...section,
      comics: section.comics.map((c) => this.comic(id, c)),
    }));
    if (source?.meta.enableTagsTranslate === true)
      await Promise.all(
        sections.flatMap((section) =>
          section.comics.map(async (comic) => {
            comic.tagDisplay = await this.tagTranslations.translate(comic.tags);
          }),
        ),
      );
    return {
      comics: sections.flatMap((s) => s.comics),
      sections,
      maxPage: raw?.maxPage,
      next: raw?.next,
      ...(meta?.cursorBased !== undefined
        ? { cursorBased: meta.cursorBased }
        : {}),
      ...(meta?.seekable !== undefined ? { seekable: meta.seekable } : {}),
    };
  }

  private thumbnailURLs(ref: OnlineComicRef, urls: unknown): string[] {
    if (!Array.isArray(urls) || urls.some((url) => typeof url !== "string"))
      throw new Error("源返回了无效的预览图片列表");
    return urls.map((url) =>
      this.assetURL({
        ...ref,
        chapterId: null,
        index: 0,
        url,
        thumbnail: true,
        preview: true,
      }),
    );
  }

  thumbnails = async (
    ref: OnlineComicRef,
    next: string | null = null,
  ): Promise<ComicThumbnailPage> => {
    refCheck(ref);
    if (next !== null && (typeof next !== "string" || next.length > 16384))
      throw new Error("无效预览分页游标");
    const source = await this.deps.registry.ready(ref.sourceId);
    const token = source.token;
    const key = JSON.stringify([token, comicKey(ref), next]);
    const pending = this.thumbnailRequests.get(key);
    if (pending) return pending;
    const result = (async () => {
      await this.loadComicInfo(source, ref.comicId);
      const raw = await this.deps.registry.rpc(
        source,
        "call",
        "comic.loadThumbnails",
        [ref.comicId, next],
      );
      if (source.token !== token) throw new Error("漫画源实例已失效");
      const cursor = raw?.next ?? null;
      if (
        cursor !== null &&
        (typeof cursor !== "string" || cursor.length > 16384)
      )
        throw new Error("源返回了无效的预览分页游标");
      if (cursor !== null && cursor === next)
        throw new Error("源返回了重复的预览分页游标");
      return {
        thumbnails: this.thumbnailURLs(ref, raw?.thumbnails),
        next: cursor,
      };
    })().finally(() => this.thumbnailRequests.delete(key));
    this.thumbnailRequests.set(key, result);
    return result;
  };

  details = async (
    ref: OnlineComicRef,
    refresh = false,
  ): Promise<OnlineComicDetails> => {
    refCheck(ref);
    const saved = this.deps.store.get<SavedComic>("comic", comicKey(ref));
    const storedSource = this.deps.registry.sourcesMap.get(ref.sourceId);
    const needsTranslatedTags =
      storedSource?.meta.enableTagsTranslate === true &&
      !saved?.details.tagDisplay;
    if (
      saved &&
      !refresh &&
      ((typeof saved.details.hasChapters === "boolean" &&
        typeof saved.details.hasThumbnailLoader === "boolean") ||
        !this.deps.registry.sourcesMap.get(ref.sourceId)?.enabled) &&
      !needsTranslatedTags
    ) {
      const details = this.decorate(saved);
      if (storedSource?.meta.enableTagsTranslate === true)
        details.tagDisplay = await this.tagTranslations.translate(details.tags);
      return details;
    }
    try {
      const source = await this.deps.registry.ready(ref.sourceId);
      const raw = await this.loadComicInfo(source, ref.comicId, refresh);
      const card = this.comic(ref.sourceId, { ...raw, id: ref.comicId });
      const details: OnlineComicDetails = {
        ...card,
        tagDisplay:
          source.meta.enableTagsTranslate === true
            ? await this.tagTranslations.translate(raw.tags)
            : undefined,
        uploader: raw.uploader,
        uploadTime: raw.uploadTime,
        stars: typeof raw.stars === "number" ? raw.stars : undefined,
        maxPage: typeof raw.maxPage === "number" ? raw.maxPage : undefined,
        chapters: chapters(raw.chapters),
        hasChapters: raw.chapters != null,
        thumbnails: Array.isArray(raw.thumbnails)
          ? this.thumbnailURLs(
              ref,
              raw.thumbnails.map((url: unknown) =>
                typeof url === "string" ? url : "",
              ),
            )
          : undefined,
        hasThumbnailLoader: await this.deps.registry.rpc(
          source,
          "has",
          "comic.loadThumbnails",
        ),
        updateTime: raw.updateTime,
        isFavorite: raw.isFavorite,
        favorite: saved?.favorite || false,
      };
      const record: SavedComic = {
        ...saved,
        ref,
        details,
        favorite: saved?.favorite || false,
      };
      this.deps.store.set("comic", comicKey(ref), record);
      return this.decorate(record);
    } catch (error) {
      if (saved)
        return {
          ...this.decorate(saved),
          tagDisplay:
            storedSource?.meta.enableTagsTranslate === true
              ? await this.tagTranslations.translate(saved.details.tags)
              : saved.details.tagDisplay,
          offline: true,
          refreshError: String(error).replace(/^Error:\s*/, ""),
        };
      throw error;
    }
  };

  tagTarget = async (
    ref: OnlineComicRef,
    namespace: string,
    tag: string,
  ): Promise<ComicTagTarget | null> => {
    refCheck(ref);
    const source = await this.deps.registry.ready(ref.sourceId);
    const callback = (await this.deps.registry.rpc(
      source,
      "has",
      "comic.onClickTag",
    ))
      ? "comic.onClickTag"
      : (await this.deps.registry.rpc(source, "has", "onClickTag"))
        ? "onClickTag"
        : null;
    if (!callback) return null;
    return clean(
      await this.deps.registry.rpc(source, "call", callback, [namespace, tag]),
    );
  };

  private decorate(saved: SavedComic): OnlineComicDetails {
    return {
      ...saved.details,
      hasChapters:
        saved.details.hasChapters ??
        !(
          saved.details.chapters.length === 1 &&
          saved.details.chapters[0].id === null
        ),
      hasThumbnailLoader: saved.details.hasThumbnailLoader ?? false,
      favorite: saved.favorite,
      lastChapterId: saved.lastChapterId,
      chapters: saved.details.chapters.map((c) => ({
        ...c,
        progress: this.deps.store.get(
          "progress",
          chapterKey({ ...saved.ref, chapterId: c.id }),
        ),
        downloaded:
          this.deps.store.get<Download>(
            "download",
            chapterKey({ ...saved.ref, chapterId: c.id }),
          )?.state === "completed",
      })),
    };
  }

  favorite = async (ref: OnlineComicRef, value: boolean) => {
    await this.details(ref);
    const saved = this.deps.store.get<SavedComic>("comic", comicKey(ref))!;
    saved.favorite = !!value;
    this.deps.store.set("comic", comicKey(ref), saved);
    this.deps.onChanged();
  };

  library = async (section: "shelf" | "history" | "downloads") => {
    const downloaded =
      section === "downloads"
        ? new Set(
            this.deps.store
              .all<Download>("download")
              .filter((download) => download.state === "completed")
              .map(comicKey),
          )
        : undefined;
    return this.deps.store
      .all<SavedComic>("comic")
      .filter((comic) =>
        section === "shelf"
          ? comic.favorite
          : section === "history"
            ? comic.opened
            : downloaded!.has(comicKey(comic.ref)),
      )
      .sort((a, b) => (b.opened || 0) - (a.opened || 0))
      .map((comic) => comic.details);
  };

  removeHistory = async (ref?: OnlineComicRef) => {
    for (const record of this.deps.store.all<SavedComic>("comic")) {
      if (!record.opened) continue;
      if (ref && comicKey(record.ref) !== comicKey(ref)) continue;
      delete record.opened;
      this.deps.store.set("comic", comicKey(record.ref), record);
    }
    this.deps.onChanged();
  };

  hubList = async (list: ComicHubList): Promise<ComicHubRef[]> => {
    if (!["readLater", "following"].includes(list))
      throw new Error("未知漫画清单");
    return this.deps.store
      .all<HubRecord>(`hub:${list}`)
      .sort((a, b) => b.addedAt - a.addedAt)
      .map((record) => record.ref);
  };

  hubSet = async (list: ComicHubList, ref: ComicHubRef, value: boolean) => {
    if (!["readLater", "following"].includes(list))
      throw new Error("未知漫画清单");
    if (
      !ref ||
      (ref.kind === "local"
        ? typeof ref.mediaId !== "string" || !ref.mediaId
        : ref.kind !== "online" ||
          typeof ref.sourceId !== "string" ||
          typeof ref.comicId !== "string" ||
          !ref.comicId)
    )
      throw new Error("无效漫画标识");
    if (list === "following" && ref.kind !== "online")
      throw new Error("追更仅支持在线漫画");
    const id = digest(JSON.stringify(ref));
    if (!value) {
      this.deps.store.delete(`hub:${list}`, id);
      if (list === "following") this.deps.store.delete("follow", id);
      this.deps.onChanged();
      return;
    }
    const previous = this.deps.store.get<HubRecord>(`hub:${list}`, id);
    this.deps.store.set(`hub:${list}`, id, {
      ref,
      addedAt: previous?.addedAt ?? Date.now(),
    });
    if (list === "following" && ref.kind === "online") {
      const saved = this.deps.store.get<SavedComic>("comic", comicKey(ref));
      this.deps.store.set("follow", id, {
        ref,
        addedAt: previous?.addedAt ?? Date.now(),
        baselineChapterIds:
          saved?.details.chapters.map((c) => c.id ?? "") ?? [],
        newChapterIds: [],
      });
    }
    this.deps.onChanged();
  };

  following = async (): Promise<ComicFollowState[]> =>
    this.deps.store
      .all<FollowRecord>("follow")
      .map(({ baselineChapterIds: _baseline, ...state }) => state)
      .sort((a, b) => b.addedAt - a.addedAt);

  checkFollowing = async (only?: OnlineComicRef) => {
    const all = this.deps.store.all<FollowRecord>("follow");
    const queue = all.filter(
      (state) => !only || comicKey(state.ref) === comicKey(only),
    );
    let next = 0;
    const worker = async () => {
      while (next < queue.length) {
        const state = queue[next++];
        const source = this.deps.registry.sourcesMap.get(state.ref.sourceId);
        if (!source?.enabled) {
          state.error = source ? "漫画源已停用" : "漫画源已卸载";
          this.deps.store.set(
            "follow",
            digest(JSON.stringify({ kind: "online", ...state.ref })),
            state,
          );
          continue;
        }
        this.backgroundSources.add(source.id);
        try {
          const details = await this.details(state.ref, true);
          if (details.offline && details.refreshError)
            throw new Error(details.refreshError);
          const chapterIds = details.chapters.map(
            (chapter) => chapter.id ?? "",
          );
          const unseen = chapterIds.filter(
            (id) => !state.baselineChapterIds.includes(id),
          );
          state.newChapterIds = [
            ...new Set([...state.newChapterIds, ...unseen]),
          ].filter((id) => {
            const progress = this.deps.store.get<Progress>(
              "progress",
              chapterKey({ ...state.ref, chapterId: id || null }),
            );
            return !progress?.completed;
          });
          state.baselineChapterIds = chapterIds;
          state.checkedAt = Date.now();
          state.error = undefined;
        } catch (error) {
          state.error = String(error).replace(/^Error:\s*/, "");
        } finally {
          this.backgroundSources.delete(source.id);
        }
        this.deps.store.set(
          "follow",
          digest(JSON.stringify({ kind: "online", ...state.ref })),
          state,
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(2, queue.length) }, worker),
    );
    this.deps.onChanged();
    return this.following();
  };

  readerItem = async (ref: OnlineChapterRef) => {
    chapterCheck(ref);
    const details = await this.details(ref);
    const chapter = details.chapters.find((c) => c.id === ref.chapterId);
    if (!chapter) throw new Error("章节不存在");
    return {
      id: `comic-online:${chapterKey(ref)}`,
      type: "comic" as const,
      title: chapter.title,
      path: "",
      folder: "",
      ext: "online",
      size: 0,
      modifiedAt: 0,
      addedAt: 0,
      missing: false,
      favorite: details.favorite,
      libraryIds: [],
      progress: chapter.progress,
      remoteData: { comicRef: ref },
      cover: details.cover,
    };
  };

  pages = async (ref: OnlineChapterRef, sessionId?: string) => {
    chapterCheck(ref);
    if (sessionId) this.sessions.set(chapterKey(ref), sessionId);
    const download = this.deps.store.get<Download>("download", chapterKey(ref));
    let urls: string[];
    if (download?.state === "completed")
      urls = download.pages.map((_p, index) => `offline:${index}`);
    else {
      const result = await this.loadChapter(ref);
      if (
        !Array.isArray(result?.images) ||
        result.images.some((url: any) => typeof url !== "string")
      )
        throw new Error("源返回了无效的章节图片");
      urls = result.images;
    }
    return urls.map((url, index) => ({
      id: `${ref.chapterId ?? "body"}:${index}`,
      name: `${index + 1}`,
      url: this.assetURL({ ...ref, url, index, thumbnail: false }),
    }));
  };

  loadChapter = (ref: OnlineChapterRef) => {
    const previous = this.chapterTails.get(ref.sourceId) || Promise.resolve();
    const result = previous
      .catch(() => {})
      .then(async () => {
        let s: Source;
        try {
          s = await this.deps.registry.ready(ref.sourceId);
        } catch (error) {
          throw new Error(
            `漫画源初始化失败：${String(error).replace(/^(?:Error:\s*)+/, "")}`,
          );
        }
        try {
          await this.loadComicInfo(s, ref.comicId);
        } catch (error) {
          throw new Error(
            `加载作品信息失败：${String(error).replace(/^(?:Error:\s*)+/, "")}`,
          );
        }
        try {
          return await this.deps.registry.rpc(s, "call", "comic.loadEp", [
            ref.comicId,
            ref.chapterId,
          ]);
        } catch (error) {
          throw new Error(
            `加载章节图片列表失败：${String(error).replace(/^(?:Error:\s*)+/, "")}`,
          );
        }
      });
    this.chapterTails.set(ref.sourceId, result);
    void result
      .finally(() => {
        if (this.chapterTails.get(ref.sourceId) === result)
          this.chapterTails.delete(ref.sourceId);
      })
      .catch(() => {});
    return result;
  };

  context = async (ref: OnlineChapterRef) => {
    const details = await this.details(ref);
    const record = this.deps.store.get<SavedComic>("comic", comicKey(ref))!;
    return {
      work: {
        id: comicKey(ref),
        title: details.title,
        chapterIds: details.chapters.map(
          (c) => `comic-online:${chapterKey({ ...ref, chapterId: c.id })}`,
        ),
      },
      chapters: await Promise.all(
        details.chapters.map((c) =>
          this.readerItem({ ...ref, chapterId: c.id }),
        ),
      ),
      preferences: record.preferences || {},
      bookmarks: this.deps.store
        .all<any>("bookmark")
        .filter((b) => b.chapterKey === chapterKey(ref))
        .map((b) => b.bookmark),
    };
  };

  saveProgress = async (ref: OnlineChapterRef, progress: Progress) => {
    chapterCheck(ref);
    if (
      !progress ||
      (progress.page != null &&
        (!Number.isSafeInteger(progress.page) || progress.page < 0)) ||
      (progress.comicOffset != null &&
        (!Number.isFinite(progress.comicOffset) ||
          progress.comicOffset < 0 ||
          progress.comicOffset > 1))
    )
      throw new Error("无效阅读位置");
    await this.details(ref);
    this.deps.store.set("progress", chapterKey(ref), progress);
    const record = this.deps.store.get<SavedComic>("comic", comicKey(ref))!;
    record.opened = Date.now();
    record.lastChapterId = ref.chapterId;
    this.deps.store.set("comic", comicKey(ref), record);
  };

  preferences = async (ref: OnlineComicRef, preferences: any) => {
    await this.details(ref);
    const record = this.deps.store.get<SavedComic>("comic", comicKey(ref))!;
    record.preferences = clean(preferences);
    this.deps.store.set("comic", comicKey(ref), record);
  };

  bookmark = async (ref: OnlineChapterRef, bookmark: ComicBookmark) => {
    chapterCheck(ref);
    if (
      typeof bookmark?.id !== "string" ||
      !Number.isSafeInteger(bookmark.page) ||
      bookmark.page < 0 ||
      !Number.isFinite(bookmark.offset) ||
      bookmark.offset < 0 ||
      bookmark.offset > 1
    )
      throw new Error("无效书签");
    this.deps.store.set("bookmark", bookmark.id, {
      chapterKey: chapterKey(ref),
      bookmark,
    });
  };

  deleteBookmark = async (id: string) => {
    this.deps.store.delete("bookmark", id);
  };

  release = async (ref: OnlineChapterRef, sessionId?: string) => {
    if (!sessionId || this.sessions.get(chapterKey(ref)) === sessionId)
      this.sessions.delete(chapterKey(ref));
  };

  close() {
    clearTimeout(this.followStartupTimer);
  }
}
