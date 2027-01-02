import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAppQueryClient,
  invalidateForHistoryChange,
  invalidateForIndexChange,
  invalidateForOnlineComicsChange,
  invalidateForOnlineNovelsChange,
  queryKeys,
  subscribeMainInvalidations,
} from "../../src/renderer/src/query";
import {
  countActiveDownloads,
  countFailedDownloads,
  useDownloadsStore,
  useLibraryStore,
  useNavigationStore,
  useSettingsStore,
} from "../../src/renderer/src/stores";
import { PagedMediaSource } from "../../src/renderer/src/layouts/source";
import {
  DEFAULT_SETTINGS,
  type IndexChange,
  type MediaItem,
} from "../../src/shared/types";

describe("TanStack Query keys and selective invalidation", () => {
  it("selectively invalidates online comics downloads on download-only events", async () => {
    const queryClient = createAppQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateForOnlineComicsChange(queryClient, { download: true });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineComics.downloads(),
    });

    invalidateSpy.mockClear();
    invalidateForOnlineComicsChange(queryClient);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineComics.all,
    });
  });

  it("selectively invalidates online novels downloads on download-only events", () => {
    const queryClient = createAppQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateForOnlineNovelsChange(queryClient, { download: true });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.downloads(),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.library("downloads"),
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.sources(),
    });

    invalidateSpy.mockClear();
    invalidateForOnlineNovelsChange(queryClient);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.all,
    });
  });

  it("invalidates comic and novel Hub/detail queries on full onChange while skipping reader queries and download-only ticks", async () => {
    const queryClient = createAppQueryClient();

    const comicKeys = {
      sources: queryKeys.onlineComics.sources(),
      downloads: queryKeys.onlineComics.downloads(),
      laterItems: queryKeys.onlineComics.laterItems("online:src:1"),
      followItems: queryKeys.onlineComics.followItems("src:1"),
      categories: queryKeys.onlineComics.categories("src", true),
      details: queryKeys.onlineComics.details("src", "1"),
      reader: ["onlineComicReader", "src", "1", "ch1"] as const,
    };
    const novelKeys = {
      sources: queryKeys.onlineNovels.sources(),
      downloads: queryKeys.onlineNovels.downloads(),
      downloadedShelf: queryKeys.onlineNovels.library("downloads"),
      details: [...queryKeys.onlineNovels.details("src", "n1"), 0] as const,
      reader: ["onlineNovelReader", "src", "n1", "ch1", 0] as const,
    };

    const seedAll = () => {
      for (const key of [
        ...Object.values(comicKeys),
        ...Object.values(novelKeys),
      ]) {
        queryClient.setQueryData(key, { ok: true });
      }
    };
    const isInvalidated = (key: readonly unknown[]) =>
      Boolean(queryClient.getQueryState(key)?.isInvalidated);

    // Download-only events must only invalidate download state, skipping
    // sources, Hub lists, details, and active reader queries.
    seedAll();
    invalidateForOnlineComicsChange(queryClient, { download: true });
    invalidateForOnlineNovelsChange(queryClient, { download: true });

    expect(isInvalidated(comicKeys.downloads)).toBe(true);
    expect(isInvalidated(comicKeys.sources)).toBe(false);
    expect(isInvalidated(comicKeys.laterItems)).toBe(false);
    expect(isInvalidated(comicKeys.followItems)).toBe(false);
    expect(isInvalidated(comicKeys.categories)).toBe(false);
    expect(isInvalidated(comicKeys.details)).toBe(false);
    expect(isInvalidated(comicKeys.reader)).toBe(false);

    expect(isInvalidated(novelKeys.downloads)).toBe(true);
    expect(isInvalidated(novelKeys.downloadedShelf)).toBe(true);
    expect(isInvalidated(novelKeys.sources)).toBe(false);
    expect(isInvalidated(novelKeys.details)).toBe(false);
    expect(isInvalidated(novelKeys.reader)).toBe(false);

    // Full onChange events must invalidate Hub lists, categories, sources, and
    // details, while keeping active reader queries untouched.
    seedAll();
    invalidateForOnlineComicsChange(queryClient);
    invalidateForOnlineNovelsChange(queryClient);

    expect(isInvalidated(comicKeys.sources)).toBe(true);
    expect(isInvalidated(comicKeys.downloads)).toBe(true);
    expect(isInvalidated(comicKeys.laterItems)).toBe(true);
    expect(isInvalidated(comicKeys.followItems)).toBe(true);
    expect(isInvalidated(comicKeys.categories)).toBe(true);
    expect(isInvalidated(comicKeys.details)).toBe(true);
    expect(isInvalidated(comicKeys.reader)).toBe(false);

    expect(isInvalidated(novelKeys.sources)).toBe(true);
    expect(isInvalidated(novelKeys.downloads)).toBe(true);
    expect(isInvalidated(novelKeys.downloadedShelf)).toBe(true);
    expect(isInvalidated(novelKeys.details)).toBe(true);
    expect(isInvalidated(novelKeys.reader)).toBe(false);
  });

  it("invalidates folders only on structural index changes and targets touched item IDs", () => {
    const queryClient = createAppQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const nonStructural: IndexChange = {
      version: 2,
      libraryIds: ["lib-1"],
      types: ["image"],
      updated: [],
      removedIds: ["item-removed"],
      structural: false,
    };
    invalidateForIndexChange(queryClient, nonStructural);

    const calledKeys = invalidateSpy.mock.calls.map(
      (call) => call[0]?.queryKey,
    );
    expect(calledKeys).toContainEqual(queryKeys.libraries.list());
    expect(calledKeys).toContainEqual(queryKeys.libraries.statistics());
    expect(calledKeys).toContainEqual(queryKeys.libraries.queriesRoot());
    expect(calledKeys).toContainEqual(queryKeys.libraries.item("item-removed"));
    expect(calledKeys).not.toContainEqual(queryKeys.libraries.foldersRoot());

    invalidateSpy.mockClear();
    invalidateForIndexChange(queryClient, {
      ...nonStructural,
      structural: true,
    });
    expect(
      invalidateSpy.mock.calls.map((call) => call[0]?.queryKey),
    ).toContainEqual(queryKeys.libraries.foldersRoot());
  });

  it("bridges main-process subscriptions and cleans them up on dispose", () => {
    const queryClient = createAppQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    useDownloadsStore.getState().reset();

    let historyCb: (() => void) | undefined;
    let exportsCb: ((jobs: any[]) => void) | undefined;
    const unsubIndex = vi.fn();
    const unsubHistory = vi.fn();
    const unsubComic = vi.fn();
    const unsubNovel = vi.fn();
    const unsubExports = vi.fn();

    const dispose = subscribeMainInvalidations(
      queryClient,
      {
        onIndexChange: () => unsubIndex,
        onHistoryChange: (cb) => {
          historyCb = cb;
          return unsubHistory;
        },
        onlineComics: {
          onChange: () => unsubComic,
        } as any,
        onlineNovels: {
          onChange: () => unsubNovel,
        } as any,
      },
      {
        onExports: (cb) => {
          exportsCb = cb;
          return unsubExports;
        },
      },
    );

    historyCb?.();
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.history.all,
    });

    exportsCb?.([
      {
        id: "job-1",
        title: "clip",
        format: "mp4",
        status: "running",
        progress: 0.4,
        output: "C:/clip.mp4",
      },
    ]);
    expect(useDownloadsStore.getState().videoExports).toHaveLength(1);
    expect(queryClient.getQueryData(queryKeys.video.exports())).toHaveLength(1);

    dispose();
    expect(unsubIndex).toHaveBeenCalledTimes(1);
    expect(unsubHistory).toHaveBeenCalledTimes(1);
    expect(unsubComic).toHaveBeenCalledTimes(1);
    expect(unsubNovel).toHaveBeenCalledTimes(1);
    expect(unsubExports).toHaveBeenCalledTimes(1);

    invalidateForHistoryChange(queryClient);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.libraries.queriesRoot(),
    });
  });
});

describe("domain Zustand stores", () => {
  beforeEach(() => {
    useNavigationStore.getState().resetNavigation();
    useLibraryStore.getState().reset();
    useSettingsStore.getState().reset();
    useDownloadsStore.getState().reset();
  });

  it("handles navigation overlay toggling and reset", () => {
    const nav = useNavigationStore.getState();
    nav.setScope({ view: "type", type: "comic" });
    nav.toggleOverlay("search");
    expect(useNavigationStore.getState().overlay).toBe("search");
    nav.toggleOverlay("search");
    expect(useNavigationStore.getState().overlay).toBeNull();
    nav.setCanBack(true);
    expect(useNavigationStore.getState().canBack).toBe(true);
    nav.resetNavigation();
    expect(useNavigationStore.getState().scope).toEqual({ view: "libraries" });
    expect(useNavigationStore.getState().canBack).toBe(false);
  });

  it("tracks library snapshots, scan updates, and revisions", () => {
    const lib = useLibraryStore.getState();
    lib.setLibrarySnapshot(
      [
        {
          id: "lib-1",
          name: "Photos",
          type: "image",
          roots: ["C:/Photos"],
          count: 12,
          createdAt: 1,
        },
      ],
      { image: 12, music: 0, video: 0, novel: 0, comic: 0 },
    );
    expect(useLibraryStore.getState().libraries).toHaveLength(1);
    expect(useLibraryStore.getState().revision).toBe(1);

    lib.setScanStatus({
      libraryId: "lib-1",
      status: "scanning",
      found: 10,
      processed: 5,
      errors: 0,
    });
    expect(useLibraryStore.getState().scans["lib-1"]?.status).toBe("scanning");
    lib.removeScanStatus("lib-1");
    expect(useLibraryStore.getState().scans["lib-1"]).toBeUndefined();
  });

  it("hydrates and patches settings", () => {
    useSettingsStore.getState().hydrateSettings({
      ...DEFAULT_SETTINGS,
      theme: "light",
    });
    expect(useSettingsStore.getState().loaded).toBe(true);
    expect(useSettingsStore.getState().settings.theme).toBe("light");

    useSettingsStore.getState().patchSettings({ reducedMotion: true });
    expect(useSettingsStore.getState().settings.reducedMotion).toBe(true);
  });

  it("aggregates active and failed download counts across comics, novels, and video exports", () => {
    useDownloadsStore.getState().setComicDownloads([
      {
        id: "c1",
        sourceId: "s",
        comicId: "cm",
        chapterId: "ch1",
        title: "Ch 1",
        comicTitle: "Comic",
        state: "downloading",
        done: 3,
        total: 10,
        createdAt: 1,
      },
      {
        id: "c2",
        sourceId: "s",
        comicId: "cm",
        chapterId: "ch2",
        title: "Ch 2",
        comicTitle: "Comic",
        state: "failed",
        done: 0,
        total: 10,
        createdAt: 2,
      },
    ]);
    useDownloadsStore.getState().setNovelDownloads([
      {
        id: "n1",
        sourceId: "s",
        novelId: "nv",
        chapterId: "ch1",
        title: "Ch 1",
        novelTitle: "Novel",
        state: "queued",
        createdAt: 1,
      },
    ]);
    useDownloadsStore.getState().setVideoExports([
      {
        id: "v1",
        title: "Clip 1",
        format: "mp4",
        status: "running",
        progress: 0.5,
        output: "C:/a.mp4",
      },
      {
        id: "v2",
        title: "Clip 2",
        format: "gif",
        status: "failed",
        progress: 0,
        output: "C:/b.gif",
      },
    ]);

    const snapshot = useDownloadsStore.getState();
    expect(countActiveDownloads(snapshot)).toBe(3);
    expect(countFailedDownloads(snapshot)).toBe(2);
  });

  it("does not emit duplicate snapshots from replaceExternalItems when items are unchanged", () => {
    const source = new PagedMediaSource(
      { type: "comic", sort: "name" },
      async () => ({ items: [], total: 0 }),
      true,
    );
    let notifications = 0;
    const unsubscribe = source.subscribe(() => {
      notifications++;
    });

    source.replaceExternalItems([]);
    expect(notifications).toBe(1);
    const v1 = source.getSnapshot().version;

    // Repeated empty arrays (e.g. while queries load) must not emit or trigger React #185 loops.
    source.replaceExternalItems([]);
    source.replaceExternalItems([]);
    expect(notifications).toBe(1);
    expect(source.getSnapshot().version).toBe(v1);

    const comicRef = { sourceId: "src", comicId: "c1" };
    const makeItem = (title: string): MediaItem => ({
      id: "comic-online-card:src:c1",
      type: "comic",
      title,
      artist: "Source",
      path: "",
      folder: "",
      ext: "online",
      size: 0,
      modifiedAt: 0,
      addedAt: 0,
      favorite: false,
      missing: false,
      cover: "https://example.com/1.jpg",
      remoteCover: "https://example.com/1.jpg",
      libraryIds: [],
      remoteData: { comicRef, comic: comicRef },
    });

    source.replaceExternalItems([makeItem("Book A")]);
    expect(notifications).toBe(2);

    // Freshly mapped equivalent items without an external change serial must not re-emit.
    source.replaceExternalItems([makeItem("Book A")]);
    expect(notifications).toBe(2);

    // Changing a field or change serial must emit.
    source.replaceExternalItems([makeItem("Book B")]);
    expect(notifications).toBe(3);
    source.replaceExternalItems([makeItem("Book B")], undefined, 0, {
      serial: 1,
      kind: "replace",
    });
    expect(notifications).toBe(4);

    unsubscribe();
    source.dispose();
  });
});
