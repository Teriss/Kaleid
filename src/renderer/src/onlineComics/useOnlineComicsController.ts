import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory, MediaItem } from "../../../shared/types";
import type {
  ComicDownloadTask,
  ComicFollowState,
  ComicHubRef,
  ComicPageSeek,
  ComicSearchPage,
  ComicSourceInfo,
  OnlineComic,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../../shared/onlineComics";
import { formatOnlineComicError as formatComicError } from "../../../shared/onlineComicErrors";
import { appendComicAutoLanguageFilter } from "../../../shared/comicSearch";
import { parseEhentaiSeekInput } from "../../../shared/ehentaiSeek";
import {
  MAX_CURSOR_JUMP_STEPS,
  emptyReadingSearchPage,
  loadReadingSearchPage,
  readingResultModePatch,
  readingResultStart,
  searchSourcePool,
  type ReadingLoadOperation,
} from "../../../shared/readingSearch";
import { ComicPreviewSession } from "../comicPreviewSession";
import { useExternalMediaSource } from "../layouts/source";
import { useReadingSearchPanel } from "../ReadingSearch";
import { queryKeys } from "../query";
import { report, useApp } from "../store";
import {
  EMPTY_COMICS,
  api,
  hub,
  isOnlineComic,
  makeSingleSearchRequestKey,
  newComicSearchId,
  refOf,
  retainedSingleSearchPages,
  setRetainedSingleSearchPages,
  singleSearchPageDefaults,
  sourceOptionDefault,
  type AggregateSearchFailure,
  type AggregateSearchGroup,
  type ComicDetailRecord,
  type HubCardItem,
  type SingleSearchPageState,
} from "./shared";
import { useOnlineComicsStore } from "./store";
import {
  buildComicDownloadQueueGroups,
  useComicCategoriesQuery,
  useComicDownloadsQuery,
  useComicFollowItemsQuery,
  useComicFollowingQuery,
  useComicLaterItemsQuery,
  useComicLibraryQuery,
  useComicReadLaterRefsQuery,
  useComicSourcesQuery,
  useDownloadedComicsView,
  useLocalComicFavoritesQuery,
  useLocalComicLibraryQuery,
  useLocalComicRecentQuery,
  useRefreshComicHub,
} from "./queries";
import { useComicCoverFlight } from "./useComicCoverFlight";
import type { ExploreTabInfo } from "./ComicExplore";

const EMPTY_COMIC_SOURCES: ComicSourceInfo[] = [];
const EMPTY_COMIC_TASKS: ComicDownloadTask[] = [];
const EMPTY_LATER_REFS: ComicHubRef[] = [];
const EMPTY_COMIC_FOLLOWS: ComicFollowState[] = [];
const EMPTY_MEDIA_ITEMS: MediaItem[] = [];
const EMPTY_HUB_ITEMS: HubCardItem[] = [];
const EMPTY_COMIC_DETAILS: OnlineComicDetails[] = [];
const EMPTY_CATEGORY_PARTS: any[] = [];

export function useOnlineComicsController({
  scope,
  navigate,
  openLocal,
  memory,
  remember,
}: {
  scope: BrowseLocation;
  navigate(scope: BrowseLocation, mode?: NavigationMode): void;
  openLocal(item: MediaItem): void;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
}) {
  const queryClient = useQueryClient();
  const reducedMotion = useApp((s) => s.settings.reducedMotion);
  const comicAutoLanguageFilters = useApp(
    (s) => s.settings.comicAutoLanguageFilters,
  );

  const comicMenuOpen = useOnlineComicsStore((s) => s.comicMenuOpen);
  const setComicMenuOpen = useOnlineComicsStore((s) => s.setComicMenuOpen);
  const sourceQuickMenuOpen = useOnlineComicsStore(
    (s) => s.sourceQuickMenuOpen,
  );
  const setSourceQuickMenuOpen = useOnlineComicsStore(
    (s) => s.setSourceQuickMenuOpen,
  );
  const downloadQueueOpen = useOnlineComicsStore((s) => s.downloadQueueOpen);
  const setDownloadQueueOpen = useOnlineComicsStore(
    (s) => s.setDownloadQueueOpen,
  );
  const downloadSourceFilter = useOnlineComicsStore(
    (s) => s.downloadSourceFilter,
  );
  const downloadSort = useOnlineComicsStore((s) => s.downloadSort);
  const downloadSearch = useOnlineComicsStore((s) => s.downloadSearch);
  const sourceSort = useOnlineComicsStore((s) => s.sourceSort);
  const setSourceSort = useOnlineComicsStore((s) => s.setSourceSort);
  const sourceOrder = useOnlineComicsStore((s) => s.sourceOrder);
  const setSourceOrder = useOnlineComicsStore((s) => s.setSourceOrder);
  const resultLayout = useOnlineComicsStore((s) => s.resultLayout);
  const resultMode = useOnlineComicsStore((s) => s.resultMode);
  const setResultPresentation = useOnlineComicsStore(
    (s) => s.setResultPresentation,
  );
  const rememberSearch = useOnlineComicsStore((s) => s.rememberSearch);
  const hubMenu = useOnlineComicsStore((s) => s.hubMenu);
  const setHubMenu = useOnlineComicsStore((s) => s.setHubMenu);

  const sourcesQuery = useComicSourcesQuery();
  const sources = sourcesQuery.data ?? EMPTY_COMIC_SOURCES;
  const sourcesLoaded = sourcesQuery.isFetched;
  const { data: tasks = EMPTY_COMIC_TASKS } = useComicDownloadsQuery();
  const { data: laterRefs = EMPTY_LATER_REFS } = useComicReadLaterRefsQuery();
  const { data: follows = EMPTY_COMIC_FOLLOWS } = useComicFollowingQuery();
  const { data: onlineHistory = EMPTY_COMICS } = useComicLibraryQuery("history");
  const { data: onlineFavorites = EMPTY_COMICS } = useComicLibraryQuery("shelf");
  const { data: downloaded = EMPTY_COMICS } = useComicLibraryQuery("downloads");
  const { data: localRecent = EMPTY_MEDIA_ITEMS } = useLocalComicRecentQuery();
  const { data: localFavorites = EMPTY_MEDIA_ITEMS } = useLocalComicFavoritesQuery();
  const { data: localLibrary = EMPTY_MEDIA_ITEMS } = useLocalComicLibraryQuery();
  const { data: laterItems = EMPTY_HUB_ITEMS } = useComicLaterItemsQuery(laterRefs);
  const { data: followItems = EMPTY_COMIC_DETAILS } = useComicFollowItemsQuery(follows);
  const refresh = useRefreshComicHub();

  const [cards, setCards] = useState<OnlineComic[]>([]);
  const [pageInfo, setPageInfo] = useState<ComicSearchPage>();
  const [aggregateGroups, setAggregateGroups] = useState<
    AggregateSearchGroup[]
  >([]);
  const [aggregateFailures, setAggregateFailures] = useState<
    AggregateSearchFailure[]
  >([]);
  const [aggregateTotal, setAggregateTotal] = useState(0);
  const [aggregateBusy, setAggregateBusy] = useState(false);
  const [aggregateError, setAggregateError] = useState("");
  const [singleSearchPages, setSingleSearchPagesState] = useState<
    Record<string, SingleSearchPageState>
  >(() => retainedSingleSearchPages);
  const singleSearchPageStore = useRef(singleSearchPages);
  const setSingleSearchPages = (
    update:
      | Record<string, SingleSearchPageState>
      | ((
          pages: Record<string, SingleSearchPageState>,
        ) => Record<string, SingleSearchPageState>),
  ) => {
    const next =
      typeof update === "function"
        ? update(singleSearchPageStore.current)
        : update;
    singleSearchPageStore.current = next;
    setRetainedSingleSearchPages(next);
    setSingleSearchPagesState(next);
  };
  const [aggregateRetrying, setAggregateRetrying] = useState<Set<string>>(
    new Set(),
  );
  const [detailOverride, setDetailOverride] = useState<ComicDetailRecord>();
  const previewSessions = useRef(new Map<string, ComicPreviewSession>());
  const detailScroll = useRef(new Map<string, number>());

  useEffect(
    () => () => {
      for (const session of previewSessions.current.values()) session.dispose();
    },
    [],
  );

  function previewSession(value: OnlineComicDetails) {
    const key = `${value.sourceId}\u0000${value.comicId}`;
    const signature = JSON.stringify([
      value.thumbnails || [],
      value.hasThumbnailLoader,
    ]);
    let session = previewSessions.current.get(key);
    if (!session || session.signature !== signature) {
      session?.dispose();
      session = new ComicPreviewSession(
        value.thumbnails || [],
        value.hasThumbnailLoader
          ? (next) => api().thumbnails(refOf(value), next)
          : undefined,
      );
      previewSessions.current.set(key, session);
    }
    return session;
  }

  const laterItemsRef = useRef(laterItems);
  laterItemsRef.current = laterItems;
  const followItemsRef = useRef(followItems);
  followItemsRef.current = followItems;
  const onlineHistoryRef = useRef(onlineHistory);
  onlineHistoryRef.current = onlineHistory;

  const downloadQueueGroups = useMemo(
    () => buildComicDownloadQueueGroups(tasks, sources),
    [tasks, sources],
  );
  const downloadTasks = useMemo(() => {
    const map = new Map<string, ComicDownloadTask>();
    for (const task of tasks)
      map.set(
        `${task.sourceId}\u0000${task.comicId}\u0000${task.chapterId ?? ""}`,
        task,
      );
    return map;
  }, [tasks]);
  const taskOf = (comic: OnlineComicRef, chapterId: string | null) =>
    downloadTasks.get(
      `${comic.sourceId}\u0000${comic.comicId}\u0000${chapterId ?? ""}`,
    );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sourceQuickBusy, setSourceQuickBusy] = useState(false);
  const sourceQuickMenu = useRef<HTMLDivElement>(null);
  const [jumpPage, setJumpPage] = useState("1");
  const [query, setQuery] = useState(scope.search || "");
  const [searchSubmitRevision, setSearchSubmitRevision] = useState(0);
  const [options, setOptions] = useState<unknown[]>([]);
  const [optionsSourceId, setOptionsSourceId] = useState<string>();
  const [aggregateIds, setAggregateIds] = useState<string[]>([]);
  const [rankingOption, setRankingOption] = useState<string>();
  const [exploreIndex, setExploreIndex] = useState(() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem("comic:active-explore") || "null",
      );
      return Number.isInteger(saved?.index) ? saved.index : 0;
    } catch {
      return 0;
    }
  });
  const page = useRef(1);
  const maxPage = useRef<number | undefined>(undefined);
  const cursors = useRef<(string | null | undefined)[]>([null]);
  const cursorBasedRef = useRef(true);
  const seekableRef = useRef(false);
  const loadingMore = useRef(false);
  const [discoverLocatingProgress, setDiscoverLocatingProgress] = useState<
    { current: number; target: number } | undefined
  >(undefined);
  const [discoverActiveSeek, setDiscoverActiveSeek] = useState<
    string | undefined
  >(undefined);
  const [discoverSeekError, setDiscoverSeekError] = useState("");
  const [singleSeekErrors, setSingleSeekErrors] = useState<
    Record<string, string>
  >({});

  const section =
    scope.section === "siteFavorites" ? "favorites" : scope.section || "home";
  const searchMode = scope.searchMode || "aggregate";

  const downloadsView = useDownloadedComicsView({
    downloaded,
    cards: downloaded,
    sources,
    tasks,
    section,
    downloadSearch,
    downloadSourceFilter,
    downloadSort,
  });

  const searchPanelState = useReadingSearchPanel({
    section: scope.section || "home",
    remoteId: scope.remoteId,
    mode: scope.searchMode,
    sourceId: scope.providerId,
    pageId: scope.comicSearchId,
  });

  const homeSources = useMemo(() => {
    const ordered = [...sources];
    if (sourceSort === "name-asc")
      ordered.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    if (sourceSort === "name-desc")
      ordered.sort((a, b) => b.name.localeCompare(a.name, "zh-CN"));
    if (sourceSort === "custom") {
      const positions = new Map(sourceOrder.map((id, index) => [id, index]));
      ordered.sort(
        (a, b) =>
          (positions.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (positions.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
    }
    return ordered;
  }, [sources, sourceSort, sourceOrder]);

  const current =
    homeSources.find((s) => s.id === scope.providerId) ||
    sources.find(
      (s) => s.enabled && s.id === localStorage.getItem("comic:active-source"),
    ) ||
    homeSources.find((s) => s.enabled);
  const sourceId = scope.providerId || current?.id;

  const { data: categoryData } = useComicCategoriesQuery(
    current?.id,
    Boolean(current?.capabilities.categories),
    current?.logged,
  );

  const pageStateKey = [
    section,
    scope.comicSearchId || "",
    sourceId || "",
    scope.search || "",
    scope.remoteId || "",
    scope.remoteKind || "",
    scope.comicChapterId || "",
    scope.comicCategory || "",
    scope.comicCategoryParam || "",
  ].join(":");
  const pageStateKeyRef = useRef(pageStateKey);
  pageStateKeyRef.current = pageStateKey;

  const detailKey = `${scope.providerId || ""}\u0000${scope.remoteId || ""}`;
  const detailKeyRef = useRef(detailKey);
  detailKeyRef.current = detailKey;
  const detailPage = !!scope.remoteId && scope.remoteKind !== "chapter";
  const detailIdentity =
    scope.providerId && scope.remoteId
      ? `comic-online-card:${scope.providerId}:${scope.remoteId}`
      : "";

  const comicRoot = useRef<HTMLElement>(null);

  const detailQuery = useQuery<OnlineComicDetails>({
    queryKey: queryKeys.onlineComics.details(
      scope.providerId ?? "",
      scope.remoteId ?? "",
    ),
    queryFn: () =>
      api().details({ sourceId: scope.providerId!, comicId: scope.remoteId! }),
    enabled: Boolean(scope.remoteId && scope.providerId),
    staleTime: Infinity,
    gcTime: 5 * 60_000,
  });

  // Intentionally outside `queryKeys.onlineComics.all` so `comic:change`
  // invalidations never refetch or remount an active comic reader session.
  const readerQuery = useQuery<MediaItem>({
    queryKey: [
      "onlineComicReader",
      scope.providerId ?? "",
      scope.remoteId ?? "",
      scope.comicChapterId ?? "",
    ],
    queryFn: () =>
      api().readerItem({
        sourceId: scope.providerId!,
        comicId: scope.remoteId!,
        chapterId: scope.comicChapterId ?? null,
      }),
    enabled: Boolean(
      scope.remoteId &&
        scope.providerId &&
        scope.remoteKind === "chapter" &&
        detailQuery.isSuccess,
    ),
    staleTime: Infinity,
    gcTime: 0,
  });

  const detailRecord: ComicDetailRecord | undefined =
    detailOverride?.key === detailKey
      ? detailOverride
      : scope.remoteId && scope.providerId
        ? detailQuery.isError
          ? {
              key: detailKey,
              status: "error",
              error: formatComicError(detailQuery.error),
            }
          : detailQuery.data
            ? { key: detailKey, status: "ready", details: detailQuery.data }
            : { key: detailKey, status: "loading" }
        : undefined;

  const details =
    detailRecord?.key === detailKey && detailRecord.status === "ready"
      ? detailRecord.details
      : undefined;
  const detailStatus =
    detailRecord?.key === detailKey ? detailRecord.status : "loading";
  const detailError =
    detailRecord?.key === detailKey ? detailRecord.error || "" : "";
  const reader =
    scope.remoteKind === "chapter" ? readerQuery.data : undefined;

  const coverFlight = useComicCoverFlight({
    comicRoot,
    detailPage,
    detailIdentity,
    detailsCover: details?.cover,
    remoteKind: scope.remoteKind,
    remoteId: scope.remoteId,
    reducedMotion,
  });

  const lastCompletedDetailKey = useRef<string>("");
  useEffect(() => {
    if (
      detailPage &&
      details &&
      lastCompletedDetailKey.current !== detailKey
    ) {
      lastCompletedDetailKey.current = detailKey;
      coverFlight.finishDetailSkeleton(detailKey);
    }
    if (!detailPage) {
      lastCompletedDetailKey.current = "";
    }
  }, [detailPage, detailKey, details]);

  const setDetailsCache = (value: OnlineComicDetails | undefined) => {
    if (value) {
      queryClient.setQueryData(
        queryKeys.onlineComics.details(value.sourceId, value.comicId),
        value,
      );
    }
    setDetailOverride(undefined);
  };

  useLayoutEffect(() => {
    if (detailPage && details && comicRoot.current)
      comicRoot.current.scrollTop = detailScroll.current.get(detailKey) || 0;
  }, [detailPage, detailKey, !!details]);

  const exploreTabs = useMemo<ExploreTabInfo[]>(
    () =>
      homeSources.flatMap((source) =>
        source.enabled
          ? source.explore.map((entry, index) => ({
              key: `${source.id}:${index}`,
              sourceId: source.id,
              sourceName: source.name,
              index,
              title: entry.title,
              type: entry.type,
            }))
          : [],
      ),
    [homeSources],
  );
  const activeExploreTab =
    exploreTabs.find(
      (tab) => tab.sourceId === sourceId && tab.index === exploreIndex,
    ) || exploreTabs[0];
  const searchableSources = homeSources.filter(
    (source) => source.enabled && source.capabilities.search,
  );

  const mounted = useRef(true);
  const generation = useRef(0);
  const aggregateGeneration = useRef(0);
  const loadedSearchKeys = useRef(new Set<string>());
  const autoStartSearchPageIds = useRef(new Set<string>());
  const singleSearchRequestIds = useRef(new Map<string, number>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      aggregateGeneration.current++;
      for (const [key, requestId] of singleSearchRequestIds.current)
        singleSearchRequestIds.current.set(key, requestId + 1);
    };
  }, []);

  const go = (
    patch: Partial<BrowseLocation>,
    mode: NavigationMode = "replace",
  ) => {
    generation.current++;
    setBusy(false);
    setError("");
    const nextSection = patch.section || section;
    const sectionChanged = Boolean(patch.section && patch.section !== section);
    navigate(
      {
        ...scope,
        view: "comic",
        type: "comic",
        providerId: sourceId,
        section,
        remoteId: undefined,
        remoteKind: undefined,
        comicChapterId: undefined,
        comicInitialPage: undefined,
        ...((patch.section && patch.section !== section) ||
        (patch.providerId && patch.providerId !== sourceId)
          ? { search: undefined }
          : {}),
        ...(sectionChanged && nextSection !== "categoryResults"
          ? { comicCategory: undefined, comicCategoryParam: undefined }
          : {}),
        ...patch,
      },
      mode,
    );
  };

  useEffect(() => {
    if (!sourceQuickMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!sourceQuickMenu.current?.contains(event.target as Node))
        setSourceQuickMenuOpen(false);
    };
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    return () =>
      window.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [sourceQuickMenuOpen, setSourceQuickMenuOpen]);

  useEffect(() => {
    generation.current++;
    setBusy(false);
    setError("");
  }, [pageStateKey]);

  useEffect(() => {
    if (section !== "discover" || !activeExploreTab) return;
    if (activeExploreTab.sourceId !== sourceId) {
      localStorage.setItem("comic:active-source", activeExploreTab.sourceId);
      localStorage.setItem(
        "comic:active-explore",
        JSON.stringify({
          sourceId: activeExploreTab.sourceId,
          index: activeExploreTab.index,
        }),
      );
      setExploreIndex(activeExploreTab.index);
      go(
        { section: "discover", providerId: activeExploreTab.sourceId },
        "replace",
      );
      return;
    }
    if (activeExploreTab.index !== exploreIndex) {
      localStorage.setItem(
        "comic:active-explore",
        JSON.stringify({
          sourceId: activeExploreTab.sourceId,
          index: activeExploreTab.index,
        }),
      );
      setExploreIndex(activeExploreTab.index);
    }
  }, [section, sourceId, exploreIndex, activeExploreTab?.key]);

  useEffect(() => {
    setOptionsSourceId(undefined);
    const optionSourceId = current?.id;
    setOptions(
      (section === "categories" || section === "categoryResults"
        ? current?.categoryOptions || []
        : current?.searchOptions || []
      ).map(sourceOptionDefault),
    );
    setOptionsSourceId(optionSourceId);
    setRankingOption(undefined);
    if (section === "discover") {
      try {
        const saved = JSON.parse(
          localStorage.getItem("comic:active-explore") || "null",
        );
        setExploreIndex(
          saved?.sourceId === current?.id && Number.isInteger(saved?.index)
            ? saved.index
            : 0,
        );
      } catch {
        setExploreIndex(0);
      }
    } else setExploreIndex(0);
  }, [current?.id, section]);

  useEffect(() => {
    setQuery(scope.search || "");
  }, [scope.search]);

  useEffect(() => {
    if (!sources.length) return;
    let saved: string[] = [];
    try {
      saved = JSON.parse(
        localStorage.getItem("comic:aggregate-sources") || "[]",
      );
    } catch {}
    const hasSaved = localStorage.getItem("comic:aggregate-sources") !== null;
    setAggregateIds(
      hasSaved
        ? saved.filter((id) =>
            sources.some(
              (source) =>
                source.id === id &&
                source.enabled &&
                source.capabilities.search,
            ),
          )
        : homeSources
            .filter((source) => source.enabled && source.capabilities.search)
            .map((source) => source.id),
    );
  }, [sources]);

  const aggregateSelectionInitialized = useRef(false);
  useEffect(() => {
    if (sources.length) aggregateSelectionInitialized.current = true;
  }, [sources]);
  useEffect(() => {
    if (aggregateSelectionInitialized.current)
      localStorage.setItem(
        "comic:aggregate-sources",
        JSON.stringify(aggregateIds),
      );
  }, [aggregateIds]);

  useEffect(() => {
    if (!comicMenuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setComicMenuOpen(false);
      }
    };
    window.addEventListener("keydown", closeOnEscape, true);
    return () => window.removeEventListener("keydown", closeOnEscape, true);
  }, [comicMenuOpen, setComicMenuOpen]);

  const singleResultPage =
    section === "categoryResults" ||
    (section === "search" && searchMode === "single" && Boolean(scope.search));
  const isAggregateSearchPage =
    section === "search" && searchMode !== "single" && Boolean(scope.search);
  const isSingleSearchRoute = section === "search" && searchMode === "single";
  const isSingleSearchPage = isSingleSearchRoute && Boolean(scope.search);
  const emptySearch = section === "search" && !scope.search;
  const categoryPageKey = JSON.stringify([
    "category",
    sourceId,
    scope.comicCategory,
    scope.comicCategoryParam,
    options,
  ]);
  const singleSearchPageKey =
    section === "categoryResults"
      ? categoryPageKey
      : scope.comicSearchId || "legacy-single-search";
  const resultStates = useRef(singleSearchPages);
  resultStates.current = singleSearchPages;
  const categoryPageLoaderRef = useRef<
    (
      number: number,
      append: boolean,
      operation?: ReadingLoadOperation,
    ) => Promise<void>
  >(async () => {});
  const defaultSingleSearchPage =
    singleSearchPages[singleSearchPageKey] ||
    singleSearchPageDefaults(
      sourceId,
      scope.search || "",
      (current?.searchOptions || []).map(sourceOptionDefault),
    );
  const singleSearchPage = defaultSingleSearchPage;
  const resultRequests = useRef(new Map<string, number>());
  const singleSearchRequestKey = makeSingleSearchRequestKey(
    singleSearchPageKey,
    sourceId || "",
    scope.search || "",
  );
  const singleSearchPending =
    isSingleSearchPage &&
    Boolean(sourceId) &&
    (searchSubmitRevision > 0 ||
      autoStartSearchPageIds.current.has(singleSearchPageKey) ||
      !singleSearchPage.pageInfo ||
      singleSearchPage.busy) &&
    !loadedSearchKeys.current.has(singleSearchRequestKey) &&
    (!sourcesLoaded || current?.id === sourceId);

  const updateSingleSearchPage = (patch: Partial<SingleSearchPageState>) => {
    setSingleSearchPages((pages) => ({
      ...pages,
      [singleSearchPageKey]: {
        ...(pages[singleSearchPageKey] || defaultSingleSearchPage),
        ...patch,
      },
    }));
  };
  const setSearchQueryDraft = (value: string) => {
    if (isSingleSearchRoute) updateSingleSearchPage({ query: value });
    else setQuery(value);
  };
  const setSearchOptionsDraft = (value: unknown[]) => {
    if (isSingleSearchRoute) updateSingleSearchPage({ options: value });
    else setOptions(value);
  };

  const displaySearchQuery = isSingleSearchRoute
    ? singleSearchPage.query
    : query;
  const displaySearchOptions = isSingleSearchRoute
    ? singleSearchPage.options
    : options;
  const displayResultLayout = isSingleSearchPage
    ? singleSearchPage.resultLayout
    : resultLayout;
  const displayResultMode = isSingleSearchPage
    ? singleSearchPage.resultMode
    : resultMode;
  const displayCards = singleResultPage
    ? singleSearchPage.cards
    : section === "search"
      ? EMPTY_COMICS
      : section === "downloads"
        ? downloadsView.filteredDownloadedCards
        : section === "following"
          ? followItems
          : cards;
  const displayPageInfo = singleResultPage
    ? singleSearchPage.pageInfo
    : section === "search"
      ? undefined
      : pageInfo;
  const displayPage = singleResultPage ? singleSearchPage.page : page.current;
  const displayJumpPage = singleResultPage
    ? singleSearchPage.jumpPage
    : jumpPage;
  const displayBusy = emptySearch
    ? false
    : isAggregateSearchPage
      ? aggregateBusy
      : singleResultPage
        ? singleSearchPage.busy || singleSearchPending
        : busy;
  const displayError = emptySearch
    ? ""
    : isAggregateSearchPage
      ? aggregateError
      : singleResultPage
        ? singleSearchPage.error
        : error;
  const canSearch =
    searchMode === "aggregate"
      ? aggregateIds.some((id) =>
          sources.some(
            (source) =>
              source.id === id && source.enabled && source.capabilities.search,
          ),
        )
      : Boolean(current?.capabilities.search);

  const openSingleSearchPage = (
    searchSourceId: string,
    keyword: string,
    searchOptions?: unknown[],
  ) => {
    const id = newComicSearchId();
    const submittedQuery = appendComicAutoLanguageFilter(
      keyword,
      searchSourceId,
      comicAutoLanguageFilters,
    );
    const searchSource = sources.find((source) => source.id === searchSourceId);
    const initial = singleSearchPageDefaults(
      searchSourceId,
      submittedQuery,
      searchOptions ||
        (searchSource?.searchOptions || []).map(sourceOptionDefault),
    );
    autoStartSearchPageIds.current.add(id);
    setSingleSearchPages((pages) => ({ ...pages, [id]: initial }));
    rememberSearch(submittedQuery);
    go(
      {
        section: "search",
        providerId: searchSourceId,
        search: submittedQuery,
        searchMode: "single",
        comicSearchId: id,
      },
      "push",
    );
  };

  const submitSearch = (rawQuery: string) => {
    remember(readingResultStart());
    searchPanelState.clearSearchPanelHideTimer();
    searchPanelState.setSearchPanelVisible(false);
    if (searchMode === "aggregate" && rawQuery.trim()) {
      const selected = sources.filter(
        (source) =>
          source.enabled &&
          source.capabilities.search &&
          aggregateIds.includes(source.id),
      );
      if (selected.length === 1) {
        openSingleSearchPage(selected[0].id, rawQuery);
        return;
      }
    }
    const submittedSource = searchMode === "single" ? sourceId || "" : "";
    const submittedQuery = submittedSource
      ? appendComicAutoLanguageFilter(
          rawQuery,
          submittedSource,
          comicAutoLanguageFilters,
        )
      : rawQuery.trim();
    rememberSearch(submittedQuery);
    const pageId =
      section === "search" && !scope.remoteId && scope.comicSearchId
        ? scope.comicSearchId
        : newComicSearchId();
    if (searchMode === "single") {
      loadedSearchKeys.current.delete(
        makeSingleSearchRequestKey(pageId, submittedSource, submittedQuery),
      );
      setSingleSearchPages((pages) => ({
        ...pages,
        [pageId]: {
          ...(pages[pageId] || defaultSingleSearchPage),
          query: submittedQuery,
          options: singleSearchPage.options,
          submittedOptions: singleSearchPage.options,
          ...(submittedQuery !== scope.search
            ? {
                cards: [],
                pageInfo: undefined,
                page: 1,
                cursors: [null],
                maxPage: undefined,
                jumpPage: "1",
                activeSeek: undefined,
                locatingProgress: undefined,
                error: "",
              }
            : {}),
        },
      }));
      setSingleSeekErrors((curr) => {
        if (!curr[pageId]) return curr;
        const next = { ...curr };
        delete next[pageId];
        return next;
      });
    } else {
      loadedSearchKeys.current.delete(`aggregate:${pageId}:${submittedQuery}`);
    }
    go({
      section: "search",
      providerId: searchMode === "single" ? sourceId : undefined,
      search: submittedQuery || undefined,
      searchMode,
      comicSearchId: pageId,
    });
    setSearchSubmitRevision((value) => value + 1);
  };

  function saveResultPreference(
    key: "layout" | "mode",
    value: "grid" | "archiveShelf" | "carousel" | "pagination" | "waterfall",
  ) {
    const nextLayout =
      key === "layout"
        ? (value as SingleSearchPageState["resultLayout"])
        : displayResultLayout;
    const nextMode =
      key === "mode"
        ? (value as SingleSearchPageState["resultMode"])
        : displayResultMode;
    if (key === "mode" && value !== displayResultMode)
      remember(readingResultStart());
    setResultPresentation(nextLayout, nextMode);
    const nextStates = { ...resultStates.current };
    for (const [id, state] of Object.entries(nextStates)) {
      let next = { ...state, resultLayout: nextLayout };
      if (key === "mode") {
        if (next.busy && next.pageInfo) {
          singleSearchRequestIds.current.set(
            id,
            (singleSearchRequestIds.current.get(id) || 0) + 1,
          );
          next = { ...next, busy: false, loadingOperation: undefined };
        }
        next = {
          ...next,
          ...readingResultModePatch(
            next,
            nextMode,
            next.pageInfo?.comics || [],
          ),
        };
      }
      nextStates[id] = next;
    }
    resultStates.current = nextStates;
    setSingleSearchPages(nextStates);
  }

  const listBusy = useRef(false);
  const loadPage = useCallback(
    async (number: number, append = false, silent = false) => {
      if (section === "categoryResults")
        return categoryPageLoaderRef.current(number, append);
      const aggregateRequest =
        section === "search" &&
        searchMode !== "single" &&
        Boolean(scope.search);
      if (silent && (aggregateRequest || listBusy.current)) return;
      const token = aggregateRequest
        ? ++aggregateGeneration.current
        : ++generation.current;
      if (!silent) {
        if (aggregateRequest) {
          setAggregateBusy(true);
          setAggregateError("");
        } else {
          listBusy.current = true;
          setBusy(true);
          setError("");
        }
        if (section === "discover" && !append) setCards([]);
        if (section === "search" && searchMode !== "single") {
          setAggregateGroups([]);
          setAggregateFailures([]);
          setAggregateTotal(0);
        }
      }
      try {
        let result: ComicSearchPage;
        if (section === "search" && scope.search && searchMode !== "single") {
          const selectedSources = homeSources.filter(
            (source) =>
              aggregateIds.includes(source.id) &&
              source.enabled &&
              source.capabilities.search,
          );
          if (!selectedSources.length) {
            setAggregateGroups([]);
            setAggregateFailures([]);
            setAggregateTotal(0);
            setAggregateError("请至少选择一个已启用的漫画源进行搜索。");
            return;
          }
          setAggregateTotal(selectedSources.length);
          setAggregateGroups([]);
          setAggregateFailures([]);
          const searchSource = async (source: ComicSourceInfo) => {
            const sourceOptions = source.searchOptions.map(sourceOptionDefault);
            try {
              const res = await api().search(
                source.id,
                appendComicAutoLanguageFilter(
                  scope.search!,
                  source.id,
                  comicAutoLanguageFilters,
                ),
                sourceOptions,
                1,
                null,
              );
              if (token !== aggregateGeneration.current || !mounted.current)
                return;
              setAggregateFailures((curr) =>
                token !== aggregateGeneration.current || !mounted.current
                  ? curr
                  : curr.filter((failure) => failure.source.id !== source.id),
              );
              setAggregateGroups((curr) => {
                if (token !== aggregateGeneration.current || !mounted.current)
                  return curr;
                const next = curr.filter(
                  (group) => group.source.id !== source.id,
                );
                if (res.comics.length)
                  next.push({ source, comics: res.comics.slice(0, 8) });
                const order = new Map(
                  selectedSources.map((item, index) => [item.id, index]),
                );
                return next.sort(
                  (left, right) =>
                    (order.get(left.source.id) ?? 0) -
                    (order.get(right.source.id) ?? 0),
                );
              });
            } catch (reason) {
              if (token !== aggregateGeneration.current || !mounted.current)
                return;
              setAggregateFailures((curr) => {
                if (token !== aggregateGeneration.current || !mounted.current)
                  return curr;
                const next = curr.filter(
                  (failure) => failure.source.id !== source.id,
                );
                next.push({ source, error: formatComicError(reason) });
                const order = new Map(
                  selectedSources.map((item, index) => [item.id, index]),
                );
                return next.sort(
                  (left, right) =>
                    (order.get(left.source.id) ?? 0) -
                    (order.get(right.source.id) ?? 0),
                );
              });
            }
          };
          await searchSourcePool(
            selectedSources,
            searchSource,
            () => token === aggregateGeneration.current && mounted.current,
          );
          if (token !== aggregateGeneration.current || !mounted.current) return;
          return;
        }
        if (!(section === "search" && searchMode === "single")) {
          setAggregateGroups([]);
          setAggregateFailures([]);
          setAggregateTotal(0);
        }
        if (
          section === "home" ||
          section === "categories" ||
          section === "sourceManager" ||
          section === "history" ||
          section === "favorites" ||
          section === "downloads" ||
          section === "readLater" ||
          section === "following"
        ) {
          result = { comics: [], maxPage: 1 };
        } else {
          if (!sourceId) {
            setCards([]);
            return;
          }
          const fetchSourcePage = (
            pageNumber: number,
            next?: string | null,
          ) => {
            if (section === "search" && scope.search)
              return api().search(
                sourceId,
                scope.search,
                options,
                pageNumber,
                next,
              );
            if (
              section === "categoryResults" &&
              scope.comicCategory === "__ranking"
            )
              return api().ranking(
                sourceId,
                String(scope.comicCategoryParam || ""),
                pageNumber,
                next,
              );
            if (section === "categoryResults" && scope.comicCategory)
              return api().category(
                sourceId,
                scope.comicCategory,
                scope.comicCategoryParam,
                options,
                pageNumber,
                next,
              );
            if (rankingOption !== undefined)
              return api().ranking(sourceId, rankingOption, pageNumber, next);
            if (section === "discover" && current?.explore.length)
              return api().explore(sourceId, exploreIndex, pageNumber, next);
            return Promise.resolve({
              comics: [],
              maxPage: 1,
            } as ComicSearchPage);
          };
          if (
            cursorBasedRef.current &&
            number > 1 &&
            cursors.current[number - 1] === undefined &&
            maxPage.current == null
          ) {
            const furthestKnown = Math.max(0, cursors.current.length - 1);
            const stepsNeeded = number - furthestKnown;
            if (stepsNeeded > MAX_CURSOR_JUMP_STEPS) {
              const limitPage = furthestKnown + MAX_CURSOR_JUMP_STEPS;
              throw new Error(
                seekableRef.current
                  ? `该源采用游标分页，不支持按页码直接跳转过远（单次最多向后定位 ${MAX_CURSOR_JUMP_STEPS} 页，当前最远可跳至第 ${limitPage} 页）；可使用日期/时间偏移（如 2024-06 或 3m）直接定位更早结果`
                  : `该源采用游标分页，不支持按页码直接跳转过远（单次最多向后定位 ${MAX_CURSOR_JUMP_STEPS} 页，当前最远可跳至第 ${limitPage} 页）`,
              );
            }
            for (
              let previousPage = Math.max(1, cursors.current.length);
              previousPage < number;
              previousPage++
            ) {
              if (token !== generation.current || !mounted.current) return;
              const nextToken = cursors.current[previousPage - 1];
              if (previousPage > 1 && nextToken == null)
                throw new Error(
                  `该漫画源最多只能访问第 ${previousPage - 1} 页`,
                );
              setDiscoverLocatingProgress({
                current: previousPage,
                target: number,
              });
              const intermediate =
                section === "discover" &&
                seekableRef.current &&
                previousPage > 1 &&
                nextToken
                  ? await api().explore(
                      sourceId,
                      exploreIndex,
                      previousPage,
                      nextToken,
                      { cursorOnly: true },
                    )
                  : await fetchSourcePage(previousPage, nextToken);
              if (token !== generation.current || !mounted.current) return;
              if (intermediate.maxPage != null)
                maxPage.current = intermediate.maxPage;
              if (intermediate.maxPage != null && number > intermediate.maxPage)
                throw new Error(
                  `该漫画源最多只能访问第 ${intermediate.maxPage} 页`,
                );
              cursors.current[previousPage] = intermediate.next ?? null;
              if (
                previousPage < number - 1 &&
                intermediate.next == null &&
                intermediate.maxPage == null
              )
                throw new Error(`该漫画源最多只能访问第 ${previousPage} 页`);
            }
            if (token !== generation.current || !mounted.current) return;
            setDiscoverLocatingProgress({ current: number, target: number });
          }
          if (
            cursorBasedRef.current &&
            number > 1 &&
            cursors.current[number - 1] == null &&
            maxPage.current == null
          )
            throw new Error(`该漫画源最多只能访问第 ${number - 1} 页`);
          result = await fetchSourcePage(number, cursors.current[number - 1]);
        }
        if (token !== generation.current || !mounted.current) return;
        page.current = number;
        cursors.current[number] = result.next;
        maxPage.current = result.maxPage;
        cursorBasedRef.current = result.cursorBased ?? true;
        seekableRef.current = Boolean(result.seekable);
        setDiscoverLocatingProgress(undefined);
        setPageInfo(result);
        setJumpPage(String(number));
        setCards((old) => {
          if (!append) return result.comics;
          const seen = new Set(
            old.map((comic) => `${comic.sourceId}:${comic.comicId}`),
          );
          return [
            ...old,
            ...result.comics.filter(
              (comic) => !seen.has(`${comic.sourceId}:${comic.comicId}`),
            ),
          ];
        });
      } catch (e) {
        if (
          aggregateRequest &&
          token === aggregateGeneration.current &&
          mounted.current
        ) {
          setAggregateError(formatComicError(e));
        } else if (
          !silent &&
          !aggregateRequest &&
          token === generation.current &&
          mounted.current
        ) {
          setError(formatComicError(e));
          if (!append) setCards([]);
        }
      } finally {
        if (!silent && mounted.current) {
          if (aggregateRequest) {
            if (token === aggregateGeneration.current) setAggregateBusy(false);
          } else if (token === generation.current) {
            listBusy.current = false;
            setBusy(false);
            setDiscoverLocatingProgress(undefined);
          }
        }
      }
    },
    [
      section,
      sourceId,
      scope.search,
      scope.comicCategory,
      scope.comicCategoryParam,
      JSON.stringify(options),
      rankingOption,
      exploreIndex,
      current?.id,
      searchMode,
      aggregateIds.join(","),
      homeSources
        .map(
          (source) =>
            `${source.id}:${source.enabled}:${source.capabilities.search}`,
        )
        .join(","),
      JSON.stringify(comicAutoLanguageFilters),
    ],
  );

  async function loadSingleSearchPage(
    pageId: string,
    searchSourceId: string,
    keyword: string,
    searchOptions: unknown[],
    number: number,
    append = false,
    defaults = singleSearchPageDefaults(searchSourceId, keyword, searchOptions),
    operation: ReadingLoadOperation = append ? "append" : "replace",
    fetchPage?: (
      page: number,
      cursor?: string | null,
    ) => Promise<ComicSearchPage>,
    activeSeekOverride?: string | null,
  ) {
    const key = pageId;
    const requestKey = JSON.stringify([
      key,
      searchSourceId,
      keyword,
      searchOptions,
      number,
    ]);
    if (
      (operation === "append" || operation === "prepend") &&
      resultStates.current[key]?.busy
    )
      return;
    const requestId = (singleSearchRequestIds.current.get(key) || 0) + 1;
    singleSearchRequestIds.current.set(key, requestId);
    resultRequests.current.set(requestKey, requestId);
    const isCurrentRequest = () =>
      mounted.current && singleSearchRequestIds.current.get(key) === requestId;
    const previousState = resultStates.current[key] || defaults;
    const isCursorBased = previousState.pageInfo?.cursorBased ?? true;
    const isSeekable = Boolean(previousState.pageInfo?.seekable);
    const effectiveKeyword = appendComicAutoLanguageFilter(
      keyword,
      searchSourceId,
      comicAutoLanguageFilters,
    );
    try {
      await loadReadingSearchPage<OnlineComic, ComicSearchPage>({
        previous: previousState,
        number,
        append,
        operation,
        cursorBased: isCursorBased,
        seekable: isSeekable,
        fetchPage:
          fetchPage ??
          ((pageNumber, cursor) =>
            api().search(
              searchSourceId,
              effectiveKeyword,
              searchOptions,
              pageNumber,
              cursor,
            )),
        fetchCursor:
          !fetchPage && isCursorBased && isSeekable
            ? (pageNumber, cursor) =>
                api().search(
                  searchSourceId,
                  effectiveKeyword,
                  searchOptions,
                  pageNumber,
                  cursor,
                  { cursorOnly: true },
                )
            : undefined,
        unpack: (result) => ({
          items: result.comics,
          next: result.next,
          maxPage: result.maxPage,
        }),
        identity: (comic) => `${comic.sourceId}:${comic.comicId}`,
        current: isCurrentRequest,
        update: (patch) => {
          if (!isCurrentRequest()) return;
          const next = {
            ...(resultStates.current[key] || defaults),
            ...patch,
            ...(activeSeekOverride !== undefined &&
            patch.busy === false &&
            !patch.error
              ? { activeSeek: activeSeekOverride ?? undefined }
              : {}),
          };
          resultStates.current = { ...resultStates.current, [key]: next };
          setSingleSearchPages((pages) => ({ ...pages, [key]: next }));
        },
        formatError: formatComicError,
      });
    } finally {
      if (resultRequests.current.get(requestKey) === requestId)
        resultRequests.current.delete(requestKey);
    }
  }

  const cancelSingleSearchJump = useCallback(() => {
    const key = singleSearchPageKey;
    const nextId = (singleSearchRequestIds.current.get(key) || 0) + 1;
    singleSearchRequestIds.current.set(key, nextId);
    const currentState = resultStates.current[key];
    if (!currentState) return;
    const next = {
      ...currentState,
      busy: false,
      loadingOperation: undefined,
      locatingProgress: undefined,
    };
    resultStates.current = { ...resultStates.current, [key]: next };
    setSingleSearchPages((pages) => ({ ...pages, [key]: next }));
  }, [singleSearchPageKey]);

  const cancelDiscoverJump = useCallback(() => {
    generation.current++;
    listBusy.current = false;
    setBusy(false);
    setDiscoverLocatingProgress(undefined);
  }, []);

  const singleSearchPageLoaderRef = useRef(loadSingleSearchPage);
  singleSearchPageLoaderRef.current = loadSingleSearchPage;

  const seekSingleSearchPage = useCallback(
    async (rawInput: string) => {
      if (!sourceId || !scope.search) return;
      const parsed = parseEhentaiSeekInput(rawInput);
      if (!parsed.ok) {
        setSingleSeekErrors((curr) => ({
          ...curr,
          [singleSearchPageKey]: parsed.error,
        }));
        return;
      }
      setSingleSeekErrors((curr) => {
        if (!curr[singleSearchPageKey]) return curr;
        const next = { ...curr };
        delete next[singleSearchPageKey];
        return next;
      });
      remember(readingResultStart());
      const state =
        resultStates.current[singleSearchPageKey] || singleSearchPage;
      const anchor =
        parsed.seek.kind === "jump" &&
        (state.activeSeek || state.visiblePage > 1)
          ? (state.cursors[state.visiblePage] ??
            state.cursors[state.visiblePage - 1] ??
            null)
          : null;
      const effectiveKeyword = appendComicAutoLanguageFilter(
        scope.search,
        sourceId,
        comicAutoLanguageFilters,
      );
      const seek: ComicPageSeek = parsed.seek;
      await singleSearchPageLoaderRef.current(
        singleSearchPageKey,
        sourceId,
        scope.search,
        state.submittedOptions,
        1,
        false,
        state,
        "replace",
        () =>
          api().search(
            sourceId,
            effectiveKeyword,
            state.submittedOptions,
            1,
            anchor,
            { seek },
          ),
        parsed.label,
      );
    },
    [
      sourceId,
      scope.search,
      singleSearchPageKey,
      singleSearchPage,
      JSON.stringify(comicAutoLanguageFilters),
    ],
  );

  const resetSingleSearchSeek = useCallback(async () => {
    if (!sourceId || !scope.search) return;
    setSingleSeekErrors((curr) => {
      if (!curr[singleSearchPageKey]) return curr;
      const next = { ...curr };
      delete next[singleSearchPageKey];
      return next;
    });
    remember(readingResultStart());
    const state = resultStates.current[singleSearchPageKey] || singleSearchPage;
    await singleSearchPageLoaderRef.current(
      singleSearchPageKey,
      sourceId,
      scope.search,
      state.submittedOptions,
      1,
      false,
      state,
      "replace",
      undefined,
      null,
    );
  }, [sourceId, scope.search, singleSearchPageKey, singleSearchPage]);

  const loadPageRef = useRef(loadPage);
  loadPageRef.current = loadPage;

  const seekDiscoverPage = useCallback(
    async (rawInput: string) => {
      if (!sourceId || section !== "discover" || !current?.explore.length)
        return;
      const parsed = parseEhentaiSeekInput(rawInput);
      if (!parsed.ok) {
        setDiscoverSeekError(parsed.error);
        return;
      }
      setDiscoverSeekError("");
      const token = ++generation.current;
      listBusy.current = true;
      setBusy(true);
      setError("");
      setDiscoverLocatingProgress(undefined);
      const anchor =
        parsed.seek.kind === "jump" && (discoverActiveSeek || page.current > 1)
          ? (cursors.current[page.current] ??
            cursors.current[page.current - 1] ??
            null)
          : null;
      try {
        const result = await api().explore(sourceId, exploreIndex, 1, anchor, {
          seek: parsed.seek,
        });
        if (token !== generation.current || !mounted.current) return;
        remember(readingResultStart());
        page.current = 1;
        cursors.current = [null, result.next];
        maxPage.current = result.maxPage;
        cursorBasedRef.current = result.cursorBased ?? true;
        seekableRef.current = Boolean(result.seekable);
        setDiscoverActiveSeek(parsed.label);
        setPageInfo(result);
        setJumpPage("1");
        setCards(result.comics);
      } catch (reason) {
        if (token === generation.current && mounted.current)
          setDiscoverSeekError(formatComicError(reason));
      } finally {
        if (token === generation.current && mounted.current) {
          listBusy.current = false;
          setBusy(false);
        }
      }
    },
    [
      sourceId,
      section,
      current?.explore.length,
      exploreIndex,
      discoverActiveSeek,
    ],
  );

  const resetDiscoverSeek = useCallback(async () => {
    setDiscoverSeekError("");
    setDiscoverActiveSeek(undefined);
    cursors.current = [null];
    page.current = 1;
    maxPage.current = undefined;
    await loadPageRef.current(1);
  }, []);

  categoryPageLoaderRef.current = async (
    number,
    append,
    operation = append ? "append" : "replace",
  ) => {
    if (!sourceId) return;
    const cached = resultStates.current[categoryPageKey];
    if (operation === "replace" && (cached?.pageInfo || cached?.busy)) return;
    await loadSingleSearchPage(
      categoryPageKey,
      sourceId,
      "",
      options,
      number,
      append,
      emptyReadingSearchPage({ resultLayout, resultMode }),
      operation,
      (pageNum, cursor) =>
        scope.comicCategory === "__ranking"
          ? api().ranking(
              sourceId,
              String(scope.comicCategoryParam || ""),
              pageNum,
              cursor,
            )
          : api().category(
              sourceId,
              scope.comicCategory || "",
              scope.comicCategoryParam,
              options,
              pageNum,
              cursor,
            ),
    );
  };

  const loadVisiblePage = useCallback(
    (
      number: number,
      append = false,
      operation: ReadingLoadOperation = append
        ? "append"
        : singleResultPage && displayResultMode === "waterfall"
          ? "jump"
          : "replace",
    ) => {
      if (operation === "replace") remember(readingResultStart());
      if (section === "categoryResults")
        return categoryPageLoaderRef.current(
          number,
          append,
          operation === "replace" ? "jump" : operation,
        );
      if (isSingleSearchPage && sourceId && scope.search)
        return singleSearchPageLoaderRef.current(
          singleSearchPageKey,
          sourceId,
          scope.search,
          singleSearchPage.submittedOptions,
          number,
          append,
          singleSearchPage,
          operation,
        );
      return loadPage(number, append);
    },
    [
      section,
      singleResultPage,
      displayResultMode,
      isSingleSearchPage,
      singleSearchPageKey,
      sourceId,
      scope.search,
      singleSearchPage,
      loadPage,
    ],
  );

  const retryAggregateSource = async (source: ComicSourceInfo) => {
    if (!scope.search || aggregateRetrying.has(source.id)) return;
    setAggregateRetrying((curr) => new Set(curr).add(source.id));
    try {
      const sourceOptions = source.searchOptions.map(sourceOptionDefault);
      const result = await api().search(
        source.id,
        appendComicAutoLanguageFilter(
          scope.search,
          source.id,
          comicAutoLanguageFilters,
        ),
        sourceOptions,
        1,
        null,
      );
      setAggregateFailures((curr) =>
        curr.filter((failure) => failure.source.id !== source.id),
      );
      setAggregateGroups((curr) => {
        const next = curr.filter((group) => group.source.id !== source.id);
        if (result.comics.length)
          next.push({ source, comics: result.comics.slice(0, 8) });
        return next;
      });
    } catch (reason) {
      setAggregateFailures((curr) =>
        curr.map((failure) =>
          failure.source.id === source.id
            ? { ...failure, error: formatComicError(reason) }
            : failure,
        ),
      );
    } finally {
      setAggregateRetrying((curr) => {
        const next = new Set(curr);
        next.delete(source.id);
        return next;
      });
    }
  };

  const loadNextWaterfallPage = useCallback(() => {
    const state = resultStates.current[singleSearchPageKey];
    if (
      !singleResultPage ||
      displayResultMode !== "waterfall" ||
      !state ||
      state.busy ||
      state.afterPaused ||
      (state.maxPage != null
        ? state.endPage >= state.maxPage
        : state.pageInfo?.next === null)
    )
      return;
    void loadVisiblePage(state.endPage + 1, true);
  }, [
    singleResultPage,
    displayResultMode,
    singleSearchPageKey,
    loadVisiblePage,
  ]);

  const loadPreviousWaterfallPage = (manual = false) => {
    const state = resultStates.current[singleSearchPageKey];
    if (
      !singleResultPage ||
      displayResultMode !== "waterfall" ||
      !state ||
      state.busy ||
      state.startPage <= 1 ||
      (!manual && state.beforePaused)
    )
      return;
    void loadVisiblePage(state.startPage - 1, false, "prepend");
  };

  useEffect(() => {
    if (section === "search") return;
    cursors.current = [null];
    page.current = 1;
    maxPage.current = undefined;
    cursorBasedRef.current = true;
    seekableRef.current = false;
    loadingMore.current = false;
    setDiscoverLocatingProgress(undefined);
    setDiscoverActiveSeek(undefined);
    setDiscoverSeekError("");
    setPageInfo(undefined);
    setJumpPage("1");
  }, [
    section,
    sourceId,
    scope.search,
    scope.comicCategory,
    scope.comicCategoryParam,
    JSON.stringify(options),
    rankingOption,
    exploreIndex,
  ]);

  useEffect(() => {
    if (section !== "search" || scope.remoteId) return;
    const autoStartedPage =
      searchMode === "single" &&
      (autoStartSearchPageIds.current.has(singleSearchPageKey) ||
        !singleSearchPage.pageInfo ||
        singleSearchPage.busy);
    if (searchSubmitRevision === 0 && !autoStartedPage) return;
    if (
      !sourcesLoaded ||
      (searchMode === "aggregate" && !aggregateSelectionInitialized.current)
    )
      return;
    if (!scope.search) {
      generation.current++;
      aggregateGeneration.current++;
      setAggregateBusy(false);
      setAggregateGroups([]);
      setAggregateFailures([]);
      setAggregateTotal(0);
      setAggregateError("");
      setCards([]);
      setError("");
      return;
    }
    if (searchMode === "single" && (!sourceId || optionsSourceId !== sourceId))
      return;
    const key =
      searchMode === "single"
        ? singleSearchRequestKey
        : `aggregate:${scope.comicSearchId || "legacy"}:${scope.search}`;
    if (loadedSearchKeys.current.has(key)) return;
    loadedSearchKeys.current.add(key);
    if (searchMode === "single" && sourceId) {
      void singleSearchPageLoaderRef.current(
        singleSearchPageKey,
        sourceId,
        scope.search,
        singleSearchPage.submittedOptions,
        1,
        false,
        singleSearchPage,
      );
    } else {
      void loadPageRef.current(1);
    }
  }, [
    section,
    scope.remoteId,
    scope.search,
    scope.comicSearchId,
    searchMode,
    sourceId,
    singleSearchPageKey,
    singleSearchRequestKey,
    JSON.stringify(singleSearchPage.submittedOptions),
    optionsSourceId,
    searchSubmitRevision,
    sourcesLoaded,
    aggregateIds.join(","),
  ]);

  const listQueryKey = [
    section,
    sourceId ?? "",
    scope.search ?? "",
    scope.comicCategory ?? "",
    scope.comicCategoryParam ?? "",
    JSON.stringify(options),
    rankingOption ?? "",
    exploreIndex ?? "",
    current?.id ?? "",
    searchMode,
    aggregateIds.join(","),
    homeSources
      .map(
        (source) =>
          `${source.id}:${source.enabled}:${source.capabilities.search}`,
      )
      .join(","),
    JSON.stringify(comicAutoLanguageFilters),
  ].join("\u0000");

  useEffect(() => {
    if (section === "categories") {
      generation.current++;
      setCards([]);
      setError("");
      setBusy(false);
      return;
    }
    if (
      section === "search" ||
      scope.remoteId ||
      [
        "home",
        "categories",
        "sourceManager",
        "history",
        "favorites",
        "downloads",
        "readLater",
        "following",
      ].includes(section)
    )
      return;
    void loadPageRef.current(page.current);
    return () => {
      generation.current++;
    };
  }, [section, scope.remoteId, listQueryKey]);

  async function run(operation: () => Promise<unknown>, reload = false) {
    const ownerPageKey = pageStateKey;
    setError("");
    try {
      await operation();
      await refresh();
      if (reload && scope.remoteId && scope.providerId) {
        setDetailsCache(
          await api().details({
            sourceId: scope.providerId,
            comicId: scope.remoteId,
          }),
        );
      }
    } catch (e) {
      if (pageStateKeyRef.current === ownerPageKey)
        setError(formatComicError(e));
    }
  }

  async function retryDetail() {
    if (!scope.providerId || !scope.remoteId) return;
    const key = detailKey;
    setDetailOverride({ key, status: "loading" });
    coverFlight.setSkeletonExitIdentity(null);
    setBusy(true);
    setError("");
    try {
      const value = await api().details(
        { sourceId: scope.providerId, comicId: scope.remoteId },
        true,
      );
      if (detailKeyRef.current === key) {
        previewSessions.current.get(key)?.dispose();
        previewSessions.current.delete(key);
        setDetailsCache(value);
        coverFlight.finishDetailSkeleton(key);
      }
    } catch (e) {
      if (detailKeyRef.current === key) {
        const message = formatComicError(e);
        setDetailOverride({ key, status: "error", error: message });
        setError(message);
      }
    } finally {
      if (detailKeyRef.current === key) setBusy(false);
    }
  }

  async function refreshDetail() {
    if (!scope.providerId || !scope.remoteId) return;
    await run(async () => {
      const key = detailKey;
      const value = await api().details(
        { sourceId: scope.providerId!, comicId: scope.remoteId! },
        true,
      );
      if (detailKeyRef.current !== key) return;
      previewSessions.current.get(key)?.dispose();
      previewSessions.current.delete(key);
      setDetailsCache(value);
    });
  }

  async function setQuickSourceEnabled(
    source: ComicSourceInfo,
    enabled: boolean,
  ) {
    setSourceQuickBusy(true);
    setError("");
    try {
      await api().enable(source.id, enabled);
      await refresh();
    } catch (e) {
      setError(formatComicError(e));
    } finally {
      setSourceQuickBusy(false);
    }
  }

  async function setAllQuickSourcesEnabled(enabled: boolean) {
    const changed = sources.filter((source) => source.enabled !== enabled);
    if (!changed.length) return;
    setSourceQuickBusy(true);
    setError("");
    try {
      for (const source of changed) await api().enable(source.id, enabled);
      await refresh();
    } catch (e) {
      setError(formatComicError(e));
      await refresh();
    } finally {
      setSourceQuickBusy(false);
    }
  }

  function reorderHomeSources(
    draggedId: string,
    targetId: string,
    insertAfter: boolean,
  ) {
    if (!draggedId || draggedId === targetId) return;
    const reordered = [...homeSources];
    const from = reordered.findIndex((source) => source.id === draggedId);
    if (from < 0) return;
    const [dragged] = reordered.splice(from, 1);
    const targetIndex = reordered.findIndex((source) => source.id === targetId);
    if (targetIndex < 0) return;
    reordered.splice(targetIndex + Number(insertAfter), 0, dragged);
    if (
      reordered.every((source, index) => source.id === homeSources[index]?.id)
    )
      return;
    setSourceOrder(reordered.map((source) => source.id));
    if (sourceSort !== "custom") setSourceSort("custom");
  }

  function open(card: OnlineComic) {
    const identity = `comic-online-card:${card.sourceId}:${card.comicId}`;
    const origin = coverFlight.cardOrigin.current;
    coverFlight.cardOrigin.current = null;
    coverFlight.detailPreview.current = {
      identity,
      sourceId: card.sourceId,
      comicId: card.comicId,
      title: card.title,
      cover: card.cover || "",
      sourceName:
        sources.find((source) => source.id === card.sourceId)?.name || "漫画源",
      origin: origin?.identity === identity ? origin.rect : undefined,
    };
    coverFlight.enteringDetailIdentity.current = null;
    go(
      {
        providerId: card.sourceId,
        remoteId: card.comicId,
        remoteKind: "comic",
      },
      "push",
    );
  }

  const readDownloaded = async (comic: OnlineComic) => {
    try {
      const value = await api().details(refOf(comic));
      const chapter =
        value.chapters.find((entry) => entry.id === value.lastChapterId) ||
        value.chapters.find((entry) => entry.progress?.page != null) ||
        value.chapters[0];
      if (chapter) {
        go(
          {
            providerId: comic.sourceId,
            remoteId: comic.comicId,
            remoteKind: "chapter",
            comicChapterId: chapter.id,
          },
          "push",
        );
        return;
      }
    } catch {
      const task = tasks.find(
        (entry) =>
          entry.sourceId === comic.sourceId &&
          entry.comicId === comic.comicId &&
          entry.chapterId,
      );
      if (task?.chapterId) {
        go(
          {
            providerId: comic.sourceId,
            remoteId: comic.comicId,
            remoteKind: "chapter",
            comicChapterId: task.chapterId,
          },
          "push",
        );
        return;
      }
    }
    open(comic);
  };

  const openHubMenu = (item: HubCardItem, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setHubMenu({ x: event.clientX, y: event.clientY, item });
  };

  const items = useMemo<MediaItem[]>(
    () =>
      displayCards.map((c) => ({
        id: `comic-online-card:${c.sourceId}:${c.comicId}`,
        type: "comic",
        title: c.title,
        artist: [
          c.subtitle,
          sources.find((source) => source.id === c.sourceId)?.name,
        ]
          .filter(Boolean)
          .join(" · "),
        path: "",
        folder: "",
        ext: "online",
        size: 0,
        modifiedAt: 0,
        addedAt: 0,
        favorite: false,
        missing: false,
        cover: c.cover,
        remoteCover: c.cover,
        libraryIds: [],
        remoteData: { comicRef: refOf(c), comic: c },
      })),
    [displayCards, sources],
  );

  const source = useExternalMediaSource(
    JSON.stringify([
      section,
      section === "categoryResults" ? categoryPageKey : scope.comicSearchId,
      sourceId,
      scope.search,
      singleSearchPage.submittedOptions,
      displayResultMode,
      displayResultMode === "waterfall" ? 0 : displayPage,
    ]),
    "comic",
    items,
    memory,
    singleSearchPage.change && {
      ...singleSearchPage.change,
      targetId:
        singleSearchPage.change.targetId &&
        `comic-online-card:${singleSearchPage.change.targetId}`,
    },
  );

  const layoutProps = {
    source,
    scope,
    memory,
    remember,
    interactive:
      (!scope.remoteId || (!details && !busy && !!error)) &&
      section !== "sourceManager",
    reducedMotion,
    open: (item: MediaItem) =>
      section === "downloads"
        ? void readDownloaded(item.remoteData!.comic)
        : open(item.remoteData!.comic),
    favorite: (item: MediaItem) => {
      void run(() => api().favorite(item.remoteData!.comicRef, true));
    },
    contextMenu: (item: MediaItem, _index: number, event: ReactMouseEvent) => {
      const comic = item.remoteData?.comic;
      if (comic) openHubMenu(comic, event);
    },
    onReachEnd: loadNextWaterfallPage,
    onReachStart:
      singleResultPage &&
      displayResultMode === "waterfall" &&
      singleSearchPage.startPage > 1
        ? () => loadPreviousWaterfallPage()
        : undefined,
    onViewportAnchorChange: (item: MediaItem) => {
      const comic = item.remoteData?.comic as OnlineComic | undefined;
      const state = resultStates.current[singleSearchPageKey];
      const itemPage =
        comic && state?.itemPages[`${comic.sourceId}:${comic.comicId}`];
      if (state && itemPage) state.visiblePage = itemPage;
    },
    minimumCellWidth: singleResultPage ? 280 : 230,
  };

  const parts =
    (categoryData?.sourceId === current?.id
      ? categoryData?.value?.parts
      : undefined) ||
    current?.categories?.parts ||
    EMPTY_CATEGORY_PARTS;

  const title =
    {
      home: "漫画",
      favorites: "本地收藏",
      discover: "发现",
      categories: "分类",
      categoryResults: scope.comicCategory || "分类结果",
      sourceManager: "漫画源",
      history: "最近阅读",
      search:
        searchMode === "single" && current
          ? `${current.name} · 搜索结果`
          : "搜索漫画",
      readLater: "稍后阅读",
      following: "追更",
      downloads: "已下载",
    }[section] || "漫画";

  const sourceName =
    sources.find(
      (s) => s.id === (details?.sourceId || scope.providerId),
    )?.name ||
    coverFlight.detailPreview.current?.sourceName ||
    "漫画源";

  const openHubItem = (item: HubCardItem) =>
    isOnlineComic(item) ? open(item) : openLocal(item);

  const removeHistoryItem = async (item: HubCardItem) => {
    if (isOnlineComic(item)) await api().removeHistory(refOf(item));
    else await window.media.removeRecent(item.id);
    await refresh();
  };

  const clearComicHistory = async () => {
    await api().removeHistory();
    while (true) {
      const res = await window.media.query({
        type: "comic",
        recent: true,
        sort: "recent",
        limit: 200,
      });
      if (!res.items.length) break;
      await Promise.all(
        res.items.map((item) => window.media.removeRecent(item.id)),
      );
      if (res.items.length < 200) break;
    }
    await refresh();
  };

  const openComicTag = async (
    comicDetails: OnlineComicDetails,
    namespace: string,
    value: string,
  ) => {
    try {
      const target = await api().tagTarget(
        refOf(comicDetails),
        namespace,
        value,
      );
      if (
        target?.page === "search" ||
        (target?.attributes && typeof target.attributes.keyword === "string")
      ) {
        openSingleSearchPage(
          comicDetails.sourceId,
          typeof target.attributes?.keyword === "string"
            ? target.attributes.keyword
            : value,
          target.attributes?.options,
        );
        return;
      }
      if (target?.action === "search" && typeof target.keyword === "string") {
        openSingleSearchPage(comicDetails.sourceId, target.keyword || value);
        return;
      }
      if (target?.action === "category" && typeof target.keyword === "string") {
        go(
          {
            section: "categoryResults",
            providerId: comicDetails.sourceId,
            searchMode: "single",
            comicCategory: target.keyword,
            comicCategoryParam: target.param ?? null,
          },
          "push",
        );
        return;
      }
    } catch {}
    openSingleSearchPage(comicDetails.sourceId, value);
  };

  const setLater = async (item: HubCardItem, value: boolean) => {
    const ref: ComicHubRef = isOnlineComic(item)
      ? { kind: "online", sourceId: item.sourceId, comicId: item.comicId }
      : { kind: "local", mediaId: item.id };
    await hub().set("readLater", ref, value);
    await refresh();
  };

  const laterIds = useMemo(
    () =>
      new Set(
        laterRefs.map((ref) =>
          ref.kind === "local"
            ? `local:${ref.mediaId}`
            : `online:${ref.sourceId}:${ref.comicId}`,
        ),
      ),
    [laterRefs],
  );

  const toggleFollow = async (comic: OnlineComic) => {
    const followed = follows.some(
      (state) =>
        state.ref.sourceId === comic.sourceId &&
        state.ref.comicId === comic.comicId,
    );
    try {
      await hub().set(
        "following",
        { kind: "online", sourceId: comic.sourceId, comicId: comic.comicId },
        !followed,
      );
      queryClient.setQueryData(
        queryKeys.onlineComics.following(),
        await hub().following(),
      );
      await refresh();
    } catch (err) {
      report(err);
    }
  };

  const checkFollowing = async () => {
    await run(async () => {
      queryClient.setQueryData(
        queryKeys.onlineComics.following(),
        await hub().checkFollowing(),
      );
    });
  };

  const needsSource =
    ["discover", "categories", "categoryResults"].includes(section) ||
    (section === "search" && searchMode === "single");

  const queueTaskCount = downloadQueueGroups.reduce(
    (count, group) => count + group.taskIds.length,
    0,
  );

  return {
    queryClient,
    section,
    searchMode,
    title,
    sourceId,
    sourceName,
    current,
    sources,
    homeSources,
    tasks,
    follows,
    followItems,
    laterItems,
    laterIds,
    onlineHistory,
    onlineFavorites,
    downloaded,
    localRecent,
    localFavorites,
    localLibrary,
    comicMenuOpen,
    setComicMenuOpen,
    downloadQueueOpen,
    setDownloadQueueOpen,
    hubMenu,
    setHubMenu,
    sourceQuickMenu,
    sourceQuickBusy,
    comicRoot,
    detailKey,
    detailIdentity,
    detailPage,
    detailScroll,
    details,
    detailStatus,
    detailError,
    reader,
    busy,
    reducedMotion,
    exploreTabs,
    activeExploreTab,
    searchableSources,
    aggregateIds,
    setAggregateIds,
    aggregateGroups,
    aggregateFailures,
    aggregateTotal,
    aggregateBusy,
    aggregateRetrying,
    parts,
    options,
    setOptions,
    setExploreIndex,
    resultLayout,
    resultMode,
    singleResultPage,
    isAggregateSearchPage,
    isSingleSearchPage,
    categoryPageKey,
    singleSearchPageKey,
    singleSearchPage,
    displaySearchQuery,
    displaySearchOptions,
    displayResultLayout,
    displayResultMode,
    displayCards,
    displayPageInfo,
    displayPage,
    displayJumpPage,
    displayBusy,
    displayError,
    canSearch,
    discoverLocatingProgress,
    discoverActiveSeek,
    discoverSeekError,
    singleSeekError: singleSeekErrors[singleSearchPageKey],
    downloadQueueGroups,
    downloadsView,
    queueTaskCount,
    needsSource,
    layoutProps,
    searchPanelState,
    coverFlight,
    refresh,
    run,
    go,
    open,
    openHubItem,
    openHubMenu,
    readDownloaded,
    taskOf,
    previewSession,
    retryDetail,
    refreshDetail,
    setQuickSourceEnabled,
    setAllQuickSourcesEnabled,
    reorderHomeSources,
    setLater,
    toggleFollow,
    checkFollowing,
    removeHistoryItem,
    clearComicHistory,
    openSingleSearchPage,
    openComicTag,
    submitSearch,
    setSearchQueryDraft,
    setSearchOptionsDraft,
    saveResultPreference,
    updateSingleSearchPage,
    loadVisiblePage,
    retryAggregateSource,
    loadPreviousWaterfallPage,
    cancelSingleSearchJump,
    cancelDiscoverJump,
    seekSingleSearchPage,
    resetSingleSearchSeek,
    seekDiscoverPage,
    resetDiscoverSeek,
    refreshDiscover: () => {
      page.current = 1;
      cursors.current = [null];
      void loadPage(1);
    },
    onFollowUpdated: (next: typeof follows) => {
      queryClient.setQueryData(queryKeys.onlineComics.following(), next);
    },
  };
}
