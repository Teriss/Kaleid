import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory, MediaItem, Progress } from "../../../shared/types";
import type {
  NovelDownloadTask,
  NovelFollowState,
  NovelHubList,
  NovelReaderState,
  NovelSourceId,
  NovelSourceInfo,
  OnlineNovel,
  OnlineNovelRef,
} from "../../../shared/onlineNovels";
import { newReadingSearchId } from "../../../shared/readingSearch";
import { act } from "../store";
import { useReadingSearchPanel } from "../ReadingSearch";
import {
  NOVEL_LIBRARY_KEYS,
  api,
  refOf,
  sameNovel,
  type NovelCardItem,
  type NovelLibraryKey,
} from "./shared";
import { useOnlineNovelsStore } from "./store";
import {
  buildDownloadQueueGroups,
  useCheckFollowingMutation,
  useDownloadedNovelsView,
  useLocalNovelsQuery,
  useNovelDetailsQuery,
  useNovelDownloadsQuery,
  useNovelFollowingQuery,
  useNovelHubMutation,
  useNovelLibraryListsQuery,
  useNovelReaderQuery,
  useNovelSourcesQuery,
} from "./queries";

const EMPTY_NOVEL_SOURCES: NovelSourceInfo[] = [];
const EMPTY_NOVEL_TASKS: NovelDownloadTask[] = [];
const EMPTY_NOVEL_FOLLOWS: NovelFollowState[] = [];
const EMPTY_LOCAL_NOVELS: MediaItem[] = [];
const EMPTY_DOWNLOADED_NOVELS: OnlineNovel[] = [];

export function useOnlineNovelsController({
  scope,
  navigate,
  onBack,
  memory,
  remember,
}: {
  scope: BrowseLocation;
  navigate(next: BrowseLocation, mode?: NavigationMode): void;
  onBack(): boolean;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
}) {
  const queryClient = useQueryClient();
  const section = scope.section || "home";
  const page = scope.novelPage || 1;

  const menuOpen = useOnlineNovelsStore((s) => s.menuOpen);
  const setMenuOpen = useOnlineNovelsStore((s) => s.setMenuOpen);
  const sourceMenuOpen = useOnlineNovelsStore((s) => s.sourceMenuOpen);
  const setSourceMenuOpen = useOnlineNovelsStore((s) => s.setSourceMenuOpen);
  const downloadQueueOpen = useOnlineNovelsStore((s) => s.downloadQueueOpen);
  const setDownloadQueueOpen = useOnlineNovelsStore(
    (s) => s.setDownloadQueueOpen,
  );
  const downloadSourceFilter = useOnlineNovelsStore(
    (s) => s.downloadSourceFilter,
  );
  const downloadSearch = useOnlineNovelsStore((s) => s.downloadSearch);
  const downloadSort = useOnlineNovelsStore((s) => s.downloadSort);
  const sourceSort = useOnlineNovelsStore((s) => s.sourceSort);
  const setSourceSort = useOnlineNovelsStore((s) => s.setSourceSort);
  const sourceOrder = useOnlineNovelsStore((s) => s.sourceOrder);
  const setSourceOrder = useOnlineNovelsStore((s) => s.setSourceOrder);
  const loginSource = useOnlineNovelsStore((s) => s.loginSource);
  const setLoginSource = useOnlineNovelsStore((s) => s.setLoginSource);
  const hubMenu = useOnlineNovelsStore((s) => s.hubMenu);
  const setHubMenu = useOnlineNovelsStore((s) => s.setHubMenu);
  const refresh = useOnlineNovelsStore((s) => s.refresh);
  const bumpRefresh = useOnlineNovelsStore((s) => s.bumpRefresh);

  const [sourceBusy, setSourceBusy] = useState(false);
  const [groupsSignature, setGroupsSignature] = useState("");
  const [readerOverride, setReaderOverride] = useState<{
    id: string;
    progress: Progress;
  }>();

  const { data: sources = EMPTY_NOVEL_SOURCES } = useNovelSourcesQuery();
  const { data: tasks = EMPTY_NOVEL_TASKS } = useNovelDownloadsQuery();
  const { data: follows = EMPTY_NOVEL_FOLLOWS } = useNovelFollowingQuery();
  const lists = useNovelLibraryListsQuery();
  const { data: localItems = EMPTY_LOCAL_NOVELS } = useLocalNovelsQuery();

  const hubMutation = useNovelHubMutation(refresh);
  const checkFollowingMutation = useCheckFollowingMutation();

  const sourceId = (scope.providerId ||
    sources.find((s) => s.enabled)?.id ||
    sources[0]?.id ||
    "") as NovelSourceId;
  const ref = useMemo<OnlineNovelRef | undefined>(
    () => (scope.remoteId ? { sourceId, novelId: scope.remoteId } : undefined),
    [sourceId, scope.remoteId],
  );
  const sourceName = sources.find((s) => s.id === sourceId)?.name || "小说源";

  const preparedReader = useRef<NovelReaderState | undefined>(undefined);
  const transitionBusy = useRef(false);
  const readerRoute = useRef("");
  readerRoute.current = JSON.stringify([
    scope.providerId,
    scope.remoteId,
    scope.novelChapterId,
  ]);

  const { details, error: detailError } = useNovelDetailsQuery(
    ref,
    refresh,
    scope.novelChapterId,
  );
  const {
    reading,
    isLoading: readerBusy,
    error: readerError,
  } = useNovelReaderQuery({
    ref,
    chapterId: scope.novelChapterId,
    refresh,
    preparedReader,
    readerOverride,
  });

  const downloadQueueGroups = useMemo(
    () => buildDownloadQueueGroups(tasks, sources),
    [tasks, sources],
  );
  const downloadsView = useDownloadedNovelsView({
    downloadedNovels: lists.downloads ?? EMPTY_DOWNLOADED_NOVELS,
    sources,
    tasks,
    section,
    downloadSearch,
    downloadSourceFilter,
    downloadSort,
  });

  const homeSources = useMemo(() => {
    const ordered = [...sources];
    if (sourceSort === "name-asc" || sourceSort === "name-desc")
      ordered.sort(
        (a, b) =>
          a.name.localeCompare(b.name, "zh-CN") *
          (sourceSort === "name-desc" ? -1 : 1),
      );
    if (sourceSort === "custom")
      ordered.sort(
        (a, b) =>
          (sourceOrder.indexOf(a.id) < 0 ? 99 : sourceOrder.indexOf(a.id)) -
          (sourceOrder.indexOf(b.id) < 0 ? 99 : sourceOrder.indexOf(b.id)),
      );
    return ordered;
  }, [sources, sourceSort, sourceOrder]);

  const searchPanelState = useReadingSearchPanel({
    section,
    remoteId: scope.remoteId,
    mode: scope.searchMode,
    sourceId: scope.providerId,
    pageId: scope.novelSearchId,
  });

  const root = useRef<HTMLElement>(null);
  const home = useRef<HTMLDivElement>(null);
  const manager = useRef<HTMLDivElement>(null);
  const quickMenu = useRef<HTMLDivElement>(null);
  const hubMemory = useRef(memory);
  const rememberHub = (patch: Partial<BrowseMemory>) => {
    hubMemory.current = { ...hubMemory.current, ...patch };
    remember(patch);
  };

  const locationKey = JSON.stringify([
    section,
    scope.providerId,
    scope.remoteId,
    scope.novelChapterId,
    scope.search,
    scope.searchMode,
    scope.novelPage,
    scope.novelSearchId,
    scope.novelSearchSources,
  ]);
  const singleSearch =
    section === "search" && scope.searchMode === "single" && !!scope.search;
  const emptySearch = section === "search" && !scope.search;

  const listLengthsSignature = Object.values(lists)
    .map((items) => items.length)
    .join(",");

  useLayoutEffect(() => {
    hubMemory.current = memory;
    const node =
      section === "home"
        ? home.current
        : section === "sources"
          ? manager.current
          : root.current;
    if (node) node.scrollTop = hubMemory.current.scrollTop || 0;
    setSourceMenuOpen(false);
    setMenuOpen(false);
  }, [locationKey]);

  useEffect(() => {
    const node =
      section === "home"
        ? home.current
        : section === "sources"
          ? manager.current
          : root.current;
    if (!node) return;
    node.scrollTop = hubMemory.current.scrollTop || 0;
  }, [
    locationKey,
    sources.length,
    listLengthsSignature,
    details?.novelId,
    groupsSignature,
  ]);

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!quickMenu.current?.contains(event.target as Node))
        setSourceMenuOpen(false);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      searchPanelState.clearSearchPanelHideTimer();
    };
  }, []);

  const go = (patch: Partial<BrowseLocation>, mode: NavigationMode = "push") =>
    navigate(
      {
        view: "novel",
        type: "novel",
        section: "home",
        ...patch,
        ...(patch.section === "search"
          ? { novelSearchId: patch.novelSearchId || newReadingSearchId() }
          : {}),
      },
      mode,
    );

  const open = (novel: OnlineNovel) =>
    go({
      section: "details",
      providerId: novel.sourceId,
      remoteId: novel.novelId,
      remoteKind: "novel",
    });

  const back = () => {
    if (!onBack())
      go(
        {
          section: scope.novelChapterId ? "details" : "home",
          providerId: sourceId,
          remoteId: scope.novelChapterId ? scope.remoteId : undefined,
        },
        "replace",
      );
  };

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (scope.novelChapterId && reading) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "f" &&
        !scope.novelChapterId
      ) {
        event.preventDefault();
        if (section !== "search")
          go({ section: "search", searchMode: "aggregate" });
      }
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog[open]") &&
        !document.querySelector(".media-context-menu")
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (menuOpen) setMenuOpen(false);
        else if (sourceMenuOpen) setSourceMenuOpen(false);
        else if (singleSearch && searchPanelState.searchPanelVisible)
          searchPanelState.setSearchPanelVisible(false);
        else if (loginSource) setLoginSource(undefined);
        else if (scope.novelChapterId || section !== "home") back();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    scope,
    section,
    loginSource,
    reading,
    menuOpen,
    sourceMenuOpen,
    singleSearch,
    searchPanelState.searchPanelVisible,
  ]);

  const read = async (
    id: string,
    progress?: Progress,
    entry?: "start" | "end",
  ) => {
    if (!ref || transitionBusy.current) return;
    if (reading && scope.novelChapterId) {
      transitionBusy.current = true;
      const expected = readerRoute.current;
      try {
        const next = await api().reader({ ...ref, chapterId: id });
        if (expected !== readerRoute.current) return;
        if (progress) next.item.progress = progress;
        else if (entry)
          next.item.progress = { scroll: entry === "end" ? 1 : 0 };
        if (entry)
          next.item.remoteData = { ...next.item.remoteData, novelEntry: entry };
        preparedReader.current = next;
      } finally {
        transitionBusy.current = false;
      }
    } else setReaderOverride(progress ? { id, progress } : undefined);
    go(
      {
        section: "details",
        providerId: ref.sourceId,
        remoteId: ref.novelId,
        remoteKind: "chapter",
        novelChapterId: id,
      },
      scope.novelChapterId ? "replace" : "push",
    );
  };

  const readDownloaded = async (novel: OnlineNovel) => {
    try {
      const value = await api().details(refOf(novel));
      const chapter =
        value.chapters.find((entry) => entry.id === value.lastChapterId) ||
        value.chapters.find((entry) => entry.progress) ||
        value.chapters[0];
      if (chapter) {
        go(
          {
            section: "details",
            providerId: novel.sourceId,
            remoteId: novel.novelId,
            remoteKind: "chapter",
            novelChapterId: chapter.id,
          },
          "push",
        );
        return;
      }
    } catch {
      const task = tasks.find((entry) => sameNovel(entry, novel));
      if (task) {
        go(
          {
            section: "details",
            providerId: novel.sourceId,
            remoteId: novel.novelId,
            remoteKind: "chapter",
            novelChapterId: task.chapterId,
          },
          "push",
        );
        return;
      }
    }
    open(novel);
  };

  const updateHub = async (
    list: NovelHubList,
    novel: OnlineNovel,
    value: boolean,
  ) => {
    await hubMutation.mutateAsync({ list, novel, value });
  };

  const hasInList = (list: NovelLibraryKey, novel: OnlineNovel) =>
    Boolean(lists[list]?.some((entry) => sameNovel(entry, novel)));

  const favorite = (novel: OnlineNovel) =>
    void act(() => updateHub("shelf", novel, !hasInList("shelf", novel)));

  const updateSources = async (ids: NovelSourceId[], enabled: boolean) => {
    setSourceBusy(true);
    try {
      for (const id of ids) await api().settings(id, { enabled });
    } finally {
      setSourceBusy(false);
    }
  };

  const reorderHomeSources = (
    draggedId: string,
    targetId: string,
    insertAfter: boolean,
  ) => {
    if (!draggedId || draggedId === targetId) return;
    const reordered = [...homeSources];
    const draggedIndex = reordered.findIndex((s) => s.id === draggedId);
    if (draggedIndex < 0) return;
    const [dragged] = reordered.splice(draggedIndex, 1);
    const targetIndex = reordered.findIndex((s) => s.id === targetId);
    if (targetIndex < 0) return;
    reordered.splice(targetIndex + Number(insertAfter), 0, dragged);
    if (reordered.every((s, index) => s.id === homeSources[index]?.id)) return;
    setSourceOrder(reordered.map((s) => s.id));
    if (sourceSort !== "custom") setSourceSort("custom");
  };

  const openHubMenu = (item: NovelCardItem, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setHubMenu({ x: event.clientX, y: event.clientY, item });
  };

  const rememberScroll = (node: HTMLElement) => {
    if (
      ["home", "sources", "details", "search"].includes(section) &&
      !(section === "search" && singleSearch)
    )
      rememberHub({ scrollTop: node.scrollTop });
  };

  const isLibrarySection = (NOVEL_LIBRARY_KEYS as readonly string[]).includes(
    section,
  );
  const libraryNovels =
    section === "downloads"
      ? downloadsView.filteredDownloadedNovels
      : lists[section as NovelLibraryKey] || [];
  const queueTaskCount = downloadQueueGroups.reduce(
    (count, group) => count + group.taskIds.length,
    0,
  );

  return {
    queryClient,
    section,
    page,
    menuOpen,
    setMenuOpen,
    downloadQueueOpen,
    setDownloadQueueOpen,
    hubMenu,
    setHubMenu,
    bumpRefresh,
    sourceBusy,
    setSourceBusy,
    setGroupsSignature,
    sources,
    homeSources,
    tasks,
    follows,
    lists,
    localItems,
    sourceId,
    ref,
    sourceName,
    details,
    detailError,
    reading,
    readerBusy,
    readerError,
    downloadQueueGroups,
    downloadsView,
    searchPanelState,
    root,
    home,
    manager,
    quickMenu,
    rememberHub,
    locationKey,
    singleSearch,
    emptySearch,
    go,
    open,
    back,
    read,
    readDownloaded,
    updateHub,
    hasInList,
    favorite,
    updateSources,
    reorderHomeSources,
    openHubMenu,
    rememberScroll,
    isLibrarySection,
    libraryNovels,
    queueTaskCount,
    followingBusy: checkFollowingMutation.isPending,
    checkFollowing: async () => {
      await checkFollowingMutation.mutateAsync();
    },
  };
}
