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
import { DEFAULT_SETTINGS, type IndexChange } from "../../src/shared/types";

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
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.downloads(),
    });

    invalidateSpy.mockClear();
    invalidateForOnlineNovelsChange(queryClient);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.onlineNovels.all,
    });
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
});
