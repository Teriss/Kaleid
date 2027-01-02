import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, LoaderCircle, Search } from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory } from "../../../shared/types";
import type {
  NovelSearchPage,
  NovelSourceId,
  NovelSourceInfo,
  OnlineNovel,
} from "../../../shared/onlineNovels";
import {
  emptyReadingSearchPage,
  limitReadingSearchHistory,
  loadReadingSearchPage,
  newReadingSearchId,
  readingResultModePatch,
  readingResultStart,
  searchSourcePool,
  type ReadingLoadOperation,
} from "../../../shared/readingSearch";
import {
  ReadingPagination,
  ReadingResultControls,
  ReadingSearchHistory,
  ReadingSearchPanel,
  ReadingWaterfallControls,
  ReadingWaterfallStart,
} from "../ReadingSearch";
import { act } from "../store";
import {
  api,
  errorText,
  NovelCards,
  NovelResults,
  persistPreference,
  preference,
  retainedNovelSearchPages,
  type NovelCardItem,
  type NovelResultPreference,
  type NovelSearchState,
} from "./shared";
import { useOnlineNovelsStore } from "./store";
import novelStyles from "./OnlineNovels.module.css";

export default function NovelExplore({
  scope,
  section,
  page,
  sourceId,
  sourceName,
  sources,
  homeSources,
  singleSearch,
  emptySearch,
  locationKey,
  memory,
  remember,
  navigate,
  go,
  open,
  openHubMenu,
  favorite,
  searchPanelVisible,
  setSearchPanelVisible,
  searchInput,
  searchPanel,
  clearSearchPanelHideTimer,
  onGroupsSignatureChange,
}: {
  scope: BrowseLocation;
  section: string;
  page: number;
  sourceId: NovelSourceId;
  sourceName: string;
  sources: NovelSourceInfo[];
  homeSources: NovelSourceInfo[];
  singleSearch: boolean;
  emptySearch: boolean;
  locationKey: string;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  navigate(next: BrowseLocation, mode?: NavigationMode): void;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
  open(novel: OnlineNovel): void;
  openHubMenu(item: NovelCardItem, event: ReactMouseEvent): void;
  favorite(novel: OnlineNovel): void;
  searchPanelVisible: boolean;
  setSearchPanelVisible(visible: boolean): void;
  searchInput: RefObject<HTMLInputElement | null>;
  searchPanel: RefObject<HTMLDivElement | null>;
  clearSearchPanelHideTimer(): void;
  onGroupsSignatureChange?(signature: string): void;
}) {
  const queryClient = useQueryClient();
  const refresh = useOnlineNovelsStore((s) => s.refresh);
  const bumpRefresh = useOnlineNovelsStore((s) => s.bumpRefresh);
  const resultPreference = useOnlineNovelsStore((s) => s.resultPreference);
  const setResultPreference = useOnlineNovelsStore(
    (s) => s.setResultPreference,
  );
  const reloadResultPreference = useOnlineNovelsStore(
    (s) => s.reloadResultPreference,
  );
  const searchHistory = useOnlineNovelsStore((s) => s.searchHistory);
  const setSearchHistory = useOnlineNovelsStore((s) => s.setSearchHistory);
  const pinnedSearchHistory = useOnlineNovelsStore(
    (s) => s.pinnedSearchHistory,
  );
  const togglePinnedSearchHistory = useOnlineNovelsStore(
    (s) => s.togglePinnedSearchHistory,
  );
  const clearSearchHistory = useOnlineNovelsStore((s) => s.clearSearchHistory);
  const removeSearchHistoryItem = useOnlineNovelsStore(
    (s) => s.removeSearchHistoryItem,
  );
  const searchHistoryCollapsed = useOnlineNovelsStore(
    (s) => s.searchHistoryCollapsed,
  );
  const toggleSearchHistoryCollapsed = useOnlineNovelsStore(
    (s) => s.toggleSearchHistoryCollapsed,
  );

  const [groups, setGroups] = useState<Record<string, NovelSearchPage>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [keyword, setKeywordValue] = useState(scope.search || "");
  const drafts = useRef(new Map<string, string>());
  const draftKey = scope.novelSearchId || "legacy";
  const setKeyword = (value: string) => {
    drafts.current.set(draftKey, value);
    setKeywordValue(value);
  };

  const searchSource =
    scope.searchMode === "single"
      ? scope.providerId ||
        sources.find((source) => source.enabled && source.capabilities.search)
          ?.id ||
        sources.find((source) => source.capabilities.search)?.id ||
        ""
      : "all";

  const [aggregateIds, setAggregateIds] = useState<string[]>(
    () => scope.novelSearchSources || preference("search-sources", []),
  );
  const aggregateSelectionTouched = useRef(false);
  const aggregateSourceIds = sources
    .filter((source) => source.capabilities.search)
    .map((source) => source.id);
  const previousAggregateSourceIds = useRef<string[]>([]);

  useEffect(() => {
    if (!aggregateSourceIds.length) return;
    const previous = previousAggregateSourceIds.current;
    setAggregateIds((current) => {
      if (!previous.length && !aggregateSelectionTouched.current) {
        const saved = preference<string[] | undefined>(
          "search-sources",
          undefined,
        );
        return saved?.length
          ? [
              ...new Set([
                ...saved.filter((id) => aggregateSourceIds.includes(id)),
                ...aggregateSourceIds.filter((id) => !saved.includes(id)),
              ]),
            ]
          : aggregateSourceIds;
      }
      const retained = current.filter((id) => aggregateSourceIds.includes(id));
      const added = aggregateSourceIds.filter((id) => !previous.includes(id));
      return aggregateSelectionTouched.current
        ? retained
        : [...new Set([...retained, ...added])];
    });
    previousAggregateSourceIds.current = aggregateSourceIds;
  }, [sources]);

  useEffect(() => {
    if (scope.novelSearchSources) setAggregateIds(scope.novelSearchSources);
  }, [locationKey]);

  const selectAggregateSources = (ids: string[]) => {
    aggregateSelectionTouched.current = true;
    setAggregateIds(ids);
  };

  const searchPages = useRef(
    new Map<string, NovelSearchState>(retainedNovelSearchPages),
  );
  const setSearchPage = (key: string, state: NovelSearchState) => {
    searchPages.current.set(key, state);
    retainedNovelSearchPages.set(key, state);
  };
  const requestIds = useRef(new Map<string, number>());
  const resultRequests = useRef(new Map<string, number>());
  const loadSerial = useRef(0);
  const resultIntent = useRef(0);
  const refreshStamp = useRef("");
  const [, setSearchStateRevision] = useState(0);

  useEffect(() => {
    setKeywordValue(drafts.current.get(draftKey) ?? scope.search ?? "");
    reloadResultPreference();
  }, [
    scope.novelSearchId,
    scope.search,
    scope.searchMode,
    sourceId,
    draftKey,
    reloadResultPreference,
  ]);

  useEffect(() => {
    onGroupsSignatureChange?.(Object.keys(groups).join(","));
  }, [groups, onGroupsSignatureChange]);

  const sourceIdentity = sources
    .filter((s) => s.enabled)
    .map((s) => `${s.id}:${s.apiNode}:${s.logged}`)
    .join("|");

  const searchPageKey = (id: string) =>
    JSON.stringify([
      scope.novelSearchId || "legacy",
      section,
      id,
      scope.search || "",
    ]);

  const activeSearchPage = searchPages.current.get(searchPageKey(sourceId));
  const resultLayout = resultPreference.layout;
  const resultMode = resultPreference.mode;

  const saveResultPreference = (patch: Partial<NovelResultPreference>) => {
    if (patch.mode && patch.mode !== resultMode) remember(readingResultStart());
    const value = { ...resultPreference, ...patch };
    setResultPreference(value);
    const nextGroups: Record<string, NovelSearchPage> = {};
    for (const [key, current] of searchPages.current) {
      let state: NovelSearchState = { ...current, resultLayout: value.layout };
      if (patch.mode) {
        if (state.busy && state.pageInfo) {
          requestIds.current.set(key, (requestIds.current.get(key) || 0) + 1);
          ++resultIntent.current;
          state = { ...state, busy: false, loadingOperation: undefined };
        }
        state = {
          ...state,
          ...readingResultModePatch(
            state,
            value.mode,
            state.pageInfo?.novels || [],
          ),
        };
      }
      setSearchPage(key, state);
      if (state.pageInfo) {
        try {
          const sourceKey = JSON.parse(key)[2] as string;
          nextGroups[sourceKey] = { ...state.pageInfo, novels: state.cards };
        } catch {}
      }
    }
    if (patch.mode) setBusy(false);
    if (Object.keys(nextGroups).length)
      setGroups((old) => ({ ...old, ...nextGroups }));
    setSearchStateRevision((rev) => rev + 1);
  };

  async function loadOne(
    id: NovelSourceId,
    serial: number,
    number = page,
    append = false,
    force = false,
    operation: ReadingLoadOperation = append ? "append" : "replace",
  ) {
    const key = searchPageKey(id);
    const requestKey = `${key}:${number}`;
    if (
      (operation === "append" || operation === "prepend") &&
      searchPages.current.get(key)?.busy
    )
      return;
    let state =
      searchPages.current.get(key) ||
      emptyReadingSearchPage<OnlineNovel, NovelSearchPage>({
        query: scope.search || "",
        resultLayout: resultPreference.layout,
        resultMode: resultPreference.mode,
      });
    const apply = () => {
      if (serial !== loadSerial.current) return;
      if (state.pageInfo)
        setGroups((old) => ({
          ...old,
          [id]: { ...state.pageInfo!, novels: state.cards },
        }));
      setErrors((old) => {
        const next = { ...old };
        if (state.error) next[id] = state.error;
        else delete next[id];
        return next;
      });
      setSearchStateRevision((value) => value + 1);
    };
    if (!force && state.pageInfo && state.page === number && !state.error) {
      state = { ...state, busy: false, loadingOperation: undefined };
      setSearchPage(key, state);
      apply();
      return;
    }
    const requestId = (requestIds.current.get(key) || 0) + 1;
    requestIds.current.set(key, requestId);
    resultRequests.current.set(requestKey, requestId);
    try {
      await loadReadingSearchPage<OnlineNovel, NovelSearchPage>({
        previous: state,
        number,
        append,
        operation,
        cursorBased: false,
        fetchPage: (pageNumber) =>
          queryClient.fetchQuery({
            queryKey: [
              "onlineNovelExplore",
              section,
              id,
              scope.search || "",
              pageNumber,
              sourceIdentity,
            ],
            queryFn: () =>
              section === "search"
                ? api().search(id, scope.search || "", pageNumber)
                : api().discover(
                    id,
                    section === "popular" ? "popular" : "latest",
                    pageNumber,
                  ),
            staleTime: force ? 0 : 30_000,
          }),
        unpack: (result) => ({
          items: result.novels,
          next: result.hasMore ? String(result.page + 1) : null,
          maxPage: result.hasMore ? undefined : result.page,
        }),
        identity: (novel) => `${novel.sourceId}:${novel.novelId}`,
        current: () =>
          requestIds.current.get(key) === requestId &&
          serial === loadSerial.current,
        update: (patch) => {
          state = { ...state, ...patch };
          setSearchPage(key, state);
          apply();
        },
        formatError: errorText,
      });
    } finally {
      if (resultRequests.current.get(requestKey) === requestId)
        resultRequests.current.delete(requestKey);
    }
  }

  useEffect(() => {
    const serial = ++loadSerial.current;
    setGroups({});
    setErrors({});
    if (
      !["discover", "popular", "search"].includes(section) ||
      (section === "search" && !scope.search)
    ) {
      setBusy(false);
      return;
    }
    const ids =
      section === "search" && scope.searchMode !== "single"
        ? sources
            .filter(
              (s) =>
                s.enabled &&
                s.capabilities.search &&
                (scope.novelSearchSources || aggregateIds).includes(s.id),
            )
            .map((s) => s.id)
        : [sourceId];
    if (!sources.length) {
      setBusy(false);
      return;
    }
    const stamp = `${sourceIdentity}:${refresh}`;
    const hasCachedSearchPages =
      section === "search" &&
      ids.every((id) => searchPages.current.get(searchPageKey(id))?.pageInfo);
    const force = refreshStamp.current !== stamp && !hasCachedSearchPages;
    refreshStamp.current = stamp;
    setBusy(true);
    void searchSourcePool(
      ids,
      (id) =>
        loadOne(
          id,
          serial,
          singleSearch
            ? searchPages.current.get(searchPageKey(id))?.page || page
            : page,
          false,
          force,
        ),
      () => serial === loadSerial.current,
    ).finally(() => {
      if (
        serial === loadSerial.current &&
        !ids.some((id) => searchPages.current.get(searchPageKey(id))?.busy)
      )
        setBusy(false);
    });
    return () => {
      ++loadSerial.current;
    };
  }, [
    section,
    scope.search,
    scope.searchMode,
    scope.novelSearchId,
    sourceId,
    page,
    sourceIdentity,
    JSON.stringify(scope.novelSearchSources),
    refresh,
  ]);

  const loadResultPage = async (
    number: number,
    append = false,
    operation: ReadingLoadOperation = append
      ? "append"
      : singleSearch && resultMode === "waterfall"
        ? "jump"
        : "replace",
  ) => {
    if (
      (operation === "append" || operation === "prepend") &&
      searchPages.current.get(searchPageKey(sourceId))?.busy
    )
      return;
    if (operation === "replace") remember(readingResultStart());
    const intent = ++resultIntent.current,
      serial = loadSerial.current;
    setBusy(true);
    try {
      await loadOne(sourceId, serial, number, append, true, operation);
      if (
        intent === resultIntent.current &&
        serial === loadSerial.current &&
        !singleSearch
      )
        navigate({ ...scope, novelPage: number }, "replace");
    } finally {
      if (intent === resultIntent.current && serial === loadSerial.current)
        setBusy(false);
    }
  };

  const loadNextWaterfallPage = () => {
    const state = searchPages.current.get(searchPageKey(sourceId));
    if (
      !singleSearch ||
      resultMode !== "waterfall" ||
      !state ||
      state.busy ||
      state.afterPaused ||
      !state.pageInfo?.hasMore
    )
      return;
    void loadResultPage(state.endPage + 1, true);
  };

  const loadPreviousWaterfallPage = (manual = false) => {
    const state = searchPages.current.get(searchPageKey(sourceId));
    if (
      !singleSearch ||
      resultMode !== "waterfall" ||
      !state ||
      state.busy ||
      state.startPage <= 1 ||
      (!manual && state.beforePaused)
    )
      return;
    void loadResultPage(state.startPage - 1, false, "prepend");
  };

  const submitSearch = (event?: FormEvent, term = keyword) => {
    event?.preventDefault();
    if (
      !term.trim() ||
      (searchSource === "all" &&
        !aggregateIds.some((id) =>
          sources.some(
            (s) => s.id === id && s.enabled && s.capabilities.search,
          ),
        ))
    )
      return;
    const history = limitReadingSearchHistory(
      [term.trim(), ...searchHistory.filter((value) => value !== term.trim())],
      pinnedSearchHistory,
      30,
    );
    remember(readingResultStart());
    setSearchHistory(history);
    persistPreference("search-sources", aggregateIds);
    const selected = sources.filter(
      (source) =>
        source.enabled &&
        source.capabilities.search &&
        aggregateIds.includes(source.id),
    );
    const directSource =
      searchSource === "all" && selected.length === 1
        ? selected[0].id
        : undefined;
    const targetSource =
      directSource || (searchSource === "all" ? undefined : searchSource);
    go({
      section: "search",
      search: term.trim(),
      novelSearchSources: targetSource ? undefined : aggregateIds,
      searchMode: targetSource ? "single" : "aggregate",
      providerId: targetSource,
      novelPage: 1,
      novelSearchId: directSource
        ? newReadingSearchId()
        : scope.novelSearchId || newReadingSearchId(),
    });
    clearSearchPanelHideTimer();
    setSearchPanelVisible(false);
    bumpRefresh();
  };

  const isExploreSection = ["discover", "popular", "search"].includes(section);
  if (!isExploreSection) return null;

  const result =
    ["discover", "popular"].includes(section) || singleSearch
      ? groups[sourceId]
      : undefined;

  return (
    <>
      {["discover", "popular"].includes(section) && (
        <header className="online-toolbar">
          <div className="comic-source-pills online-source-selector">
            {homeSources
              .filter((s) => s.enabled)
              .map((source) => (
                <button
                  key={source.id}
                  className={sourceId === source.id ? "active" : ""}
                  onClick={() => go({ section, providerId: source.id })}
                >
                  {source.name}
                </button>
              ))}
            <span className="spacer" />
            <button
              className="text-button"
              onClick={() =>
                go({
                  section: "search",
                  providerId: sourceId,
                  searchMode: "single",
                })
              }
            >
              <Search size={16} />
              搜索当前源
            </button>
          </div>
          <nav
            className="online-tabs comic-discovery-tabs"
            aria-label="小说发现"
          >
            <button
              className={section === "discover" ? "active" : ""}
              onClick={() => go({ section: "discover", providerId: sourceId })}
            >
              最近更新
            </button>
            <button
              className={section === "popular" ? "active" : ""}
              onClick={() => go({ section: "popular", providerId: sourceId })}
            >
              热门作品
            </button>
          </nav>
        </header>
      )}
      {section === "search" && (
        <ReadingSearchPanel
          kind="小说"
          mode={scope.searchMode === "single" ? "single" : "aggregate"}
          sourceName={sourceName}
          query={keyword}
          change={setKeyword}
          submit={() => submitSearch()}
          clear={() =>
            go({
              section: "search",
              providerId: sourceId,
              searchMode: scope.searchMode,
              novelSearchId: scope.novelSearchId,
            })
          }
          hasQuery={!!scope.search}
          canSearch={
            !!keyword.trim() &&
            (scope.searchMode === "single" ||
              aggregateIds.some((id) =>
                sources.some(
                  (s) => s.id === id && s.enabled && s.capabilities.search,
                ),
              ))
          }
          visible={searchPanelVisible}
          inputRef={searchInput}
          panelRef={searchPanel}
          sources={homeSources.filter(
            (source) => source.enabled && source.capabilities.search,
          )}
          selected={aggregateIds}
          select={selectAggregateSources}
          extra={
            <div className="comic-search-extra-controls">
              {singleSearch && (
                <ReadingResultControls
                  layout={resultLayout}
                  mode={resultMode}
                  changeLayout={(layout) => saveResultPreference({ layout })}
                  changeMode={(mode) => saveResultPreference({ mode })}
                />
              )}
            </div>
          }
        >
          {!scope.search && (
            <ReadingSearchHistory
              terms={searchHistory}
              pinned={pinnedSearchHistory}
              collapsed={searchHistoryCollapsed}
              toggle={toggleSearchHistoryCollapsed}
              togglePin={togglePinnedSearchHistory}
              clear={clearSearchHistory}
              remove={removeSearchHistoryItem}
              submit={(term) => submitSearch(undefined, term)}
            />
          )}
        </ReadingSearchPanel>
      )}
      {singleSearch && (
        <div className="online-row comic-single-result-heading">
          <strong>{scope.search}</strong>
          <span className="muted">{sourceName}</span>
          <span className="spacer" />
          <button
            className="text-button"
            onClick={() => {
              setSearchPanelVisible(true);
              searchInput.current?.focus();
            }}
          >
            <Search size={16} />
            修改搜索
          </button>
        </div>
      )}
      {busy && !emptySearch && (
        <div className="online-loading" role="status">
          <LoaderCircle className="spin" size={20} />
          正在加载…
        </div>
      )}
      {Object.entries(errors)
        .filter(
          ([id]) =>
            !emptySearch &&
            !(
              singleSearch &&
              resultMode === "waterfall" &&
              id === sourceId &&
              result?.novels.length
            ),
        )
        .map(([id, error]) => (
          <div className="novel-error" role="alert" key={id}>
            <strong>{sources.find((s) => s.id === id)?.name}</strong>
            <p>{error}</p>
            <button
              onClick={() =>
                void loadOne(
                  id as NovelSourceId,
                  loadSerial.current,
                  page,
                  false,
                  true,
                )
              }
            >
              重试此源
            </button>
            {/verification|auth-required|permission/.test(error) && (
              <button
                onClick={() =>
                  void act(() => api().webLogin(id as NovelSourceId))
                }
              >
                打开源站登录与验证
              </button>
            )}
          </div>
        ))}
      {section === "search" &&
        scope.search &&
        scope.searchMode !== "single" && (
          <div className="comic-aggregate-results novel-aggregate">
            {homeSources
              .filter((source) => groups[source.id]?.novels.length)
              .map((source) => [source.id, groups[source.id]] as const)
              .map(([id, g]) => (
                <section className="comic-aggregate-group" key={id}>
                  <div className="comic-aggregate-heading">
                    <button
                      className="comic-aggregate-source-link"
                      onClick={() =>
                        go({
                          section: "search",
                          search: scope.search,
                          searchMode: "single",
                          providerId: id,
                        })
                      }
                    >
                      <strong>{sources.find((s) => s.id === id)?.name}</strong>
                      <span>{g.novels.length} 条预览</span>
                      <ArrowRight size={15} />
                    </button>
                    <button
                      className="text-button"
                      onClick={() =>
                        go({
                          section: "search",
                          search: scope.search,
                          searchMode: "single",
                          providerId: id,
                        })
                      }
                    >
                      查看此源全部结果
                    </button>
                  </div>
                  <NovelCards novels={g.novels.slice(0, 8)} open={open} />
                </section>
              ))}
            {!busy &&
              scope.search &&
              !Object.values(groups).some((g) => g.novels.length) && (
                <p className={novelStyles.muted}>
                  {Object.keys(errors).length ===
                  sources.filter((s) => s.enabled).length
                    ? "所有源搜索失败，请检查上方错误后重试"
                    : "未找到小说"}
                </p>
              )}
          </div>
        )}
      {(["discover", "popular"].includes(section) ||
        (section === "search" && scope.searchMode === "single")) &&
        result && (
          <>
            {singleSearch && resultMode === "waterfall" && activeSearchPage && (
              <ReadingWaterfallStart
                state={activeSearchPage}
                load={() => loadPreviousWaterfallPage(true)}
              />
            )}
            <NovelResults
              key={`${scope.novelSearchId || ""}:${sourceId}:${section}:${resultMode === "waterfall" ? "waterfall" : result.page}:${scope.search || ""}`}
              novels={result.novels}
              memory={
                singleSearch ? { ...memory, layout: resultLayout } : memory
              }
              remember={remember}
              open={open}
              contextMenu={openHubMenu}
              favorite={favorite}
              onReachEnd={loadNextWaterfallPage}
              onReachStart={
                activeSearchPage && activeSearchPage.startPage > 1
                  ? () => loadPreviousWaterfallPage()
                  : undefined
              }
              change={activeSearchPage?.change}
              onViewportAnchorChange={(item) => {
                const state = searchPages.current.get(searchPageKey(sourceId));
                const novel = item.remoteData?.novel as OnlineNovel | undefined;
                const itemPage =
                  novel &&
                  state?.itemPages[`${novel.sourceId}:${novel.novelId}`];
                if (state && itemPage) state.visiblePage = itemPage;
              }}
            />
            {!result.novels.length && (
              <p className={novelStyles.muted}>未找到小说</p>
            )}
            {(!singleSearch || resultMode === "pagination") && (
              <ReadingPagination
                page={result.page}
                maxPage={activeSearchPage?.maxPage}
                busy={busy}
                hasMore={result.hasMore}
                jump={activeSearchPage?.jumpPage || String(result.page)}
                changeJump={
                  singleSearch
                    ? (value) => {
                        const state = searchPages.current.get(
                          searchPageKey(sourceId),
                        );
                        if (state) {
                          state.jumpPage = value;
                          setSearchStateRevision((v) => v + 1);
                        }
                      }
                    : undefined
                }
                go={(number) => void loadResultPage(number)}
              />
            )}
            {singleSearch && resultMode === "waterfall" && activeSearchPage && (
              <ReadingWaterfallControls
                state={activeSearchPage}
                hasMore={result.hasMore}
                changeJump={(value) => {
                  activeSearchPage.jumpPage = value;
                  setSearchStateRevision((v) => v + 1);
                }}
                go={(number) => void loadResultPage(number)}
                load={() =>
                  void loadResultPage(activeSearchPage.endPage + 1, true)
                }
              />
            )}
          </>
        )}
    </>
  );
}
