import type { MouseEvent as ReactMouseEvent } from "react";
import { RefreshCw } from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory } from "../../../shared/types";
import type {
  ComicSearchPage,
  ComicSourceInfo,
  OnlineComic,
} from "../../../shared/onlineComics";
import { IconButton } from "../components";
import BravaisWall from "../layouts/BravaisWall";
import { ContentNavigationContext } from "../layouts/ContentNavigation";
import type { LayoutProps } from "../layouts/shared";
import { ReadingResults } from "../ReadingHub";
import { ReadingPagination, type ReadingSeekControls } from "../ReadingSearch";
import {
  ComicCards,
  SourceOptions,
  categoryDisplayLabel,
  newComicSearchId,
  optionText,
  optionValue,
  type HubCardItem,
  type SingleSearchPageState,
} from "./shared";
import { ComicCollectionsView } from "./ComicHub";
import {
  ComicAggregateResults,
  ComicWaterfallControlsSection,
  ComicWaterfallStartSection,
} from "./ComicSearch";
import type { useOnlineComicsController } from "./useOnlineComicsController";

export interface ExploreTabInfo {
  key: string;
  sourceId: string;
  sourceName: string;
  index: number;
  title: string;
  type: string;
}

export function ComicExploreToolbar({
  section,
  sourceId,
  current,
  homeSources,
  exploreTabs,
  activeExploreTab,
  needsSource,
  singleResultPage,
  resultLayout,
  resultMode,
  busy,
  parts,
  options,
  setOptions,
  setExploreIndex,
  refreshDiscover,
  saveResultPreference,
  openSingleSearchPage,
  go,
}: {
  section: string;
  sourceId?: string;
  current?: ComicSourceInfo;
  homeSources: ComicSourceInfo[];
  exploreTabs: ExploreTabInfo[];
  activeExploreTab?: ExploreTabInfo;
  needsSource: boolean;
  singleResultPage: boolean;
  resultLayout: "grid" | "archiveShelf" | "carousel";
  resultMode: "pagination" | "waterfall";
  busy: boolean;
  parts: any[];
  options: unknown[];
  setOptions(values: unknown[]): void;
  setExploreIndex(index: number): void;
  refreshDiscover(): void;
  saveResultPreference(
    key: "layout" | "mode",
    value: "grid" | "archiveShelf" | "carousel" | "pagination" | "waterfall",
  ): void;
  openSingleSearchPage(
    sourceId: string,
    keyword: string,
    options?: unknown[],
  ): void;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
}) {
  return (
    <header className="online-toolbar">
      {(section === "discover" ||
        (singleResultPage && section === "categoryResults")) && (
        <div className="online-row">
          <span className="spacer" />
          {section === "discover" && activeExploreTab && (
            <IconButton
              label="刷新发现"
              disabled={busy}
              onClick={refreshDiscover}
            >
              <RefreshCw size={16} />
            </IconButton>
          )}
          {singleResultPage && section === "categoryResults" ? (
            <div className="comic-result-controls">
              <label>
                布局
                <select
                  aria-label="单源结果布局"
                  value={resultLayout}
                  onChange={(event) =>
                    saveResultPreference(
                      "layout",
                      event.target.value as
                        | "grid"
                        | "archiveShelf"
                        | "carousel",
                    )
                  }
                >
                  <option value="grid">标准网格</option>
                  <option value="archiveShelf">立体书架</option>
                  <option value="carousel">封面流</option>
                </select>
              </label>
              <label>
                结果
                <select
                  aria-label="结果加载方式"
                  value={resultMode}
                  onChange={(event) =>
                    saveResultPreference(
                      "mode",
                      event.target.value as "pagination" | "waterfall",
                    )
                  }
                >
                  <option value="pagination">分页</option>
                  <option value="waterfall">瀑布流</option>
                </select>
              </label>
            </div>
          ) : null}
        </div>
      )}
      {section === "discover" && (
        <div
          className="online-tabs comic-discovery-tabs"
          role="tablist"
          aria-label="发现栏目"
        >
          {exploreTabs.map((tab) => (
            <button
              type="button"
              role="tab"
              key={tab.key}
              aria-selected={tab.key === activeExploreTab?.key}
              className={tab.key === activeExploreTab?.key ? "active" : ""}
              title={`${tab.title} · ${tab.sourceName}`}
              onClick={() => {
                setExploreIndex(tab.index);
                localStorage.setItem("comic:active-source", tab.sourceId);
                localStorage.setItem(
                  "comic:active-explore",
                  JSON.stringify({
                    sourceId: tab.sourceId,
                    index: tab.index,
                  }),
                );
                go(
                  {
                    section: "discover",
                    providerId: tab.sourceId,
                    search: undefined,
                  },
                  "replace",
                );
              }}
            >
              {tab.title}
            </button>
          ))}
          {!exploreTabs.length && (
            <span className="muted">当前没有可用的发现栏目</span>
          )}
        </div>
      )}
      {needsSource &&
        section !== "categoryResults" &&
        section !== "search" &&
        section !== "discover" && (
          <div
            className="comic-source-pills online-source-selector"
            aria-label="选择漫画源"
          >
            {homeSources
              .filter(
                (source) =>
                  source.enabled &&
                  (section !== "categories" || source.capabilities.categories),
              )
              .map((source) => (
                <button
                  type="button"
                  key={source.id}
                  className={source.id === sourceId ? "active" : ""}
                  aria-pressed={source.id === sourceId}
                  onClick={() => {
                    localStorage.setItem("comic:active-source", source.id);
                    go(
                      {
                        providerId: source.id,
                        section:
                          section === "categories" ? "categories" : "search",
                        search: undefined,
                        searchMode:
                          section === "categories" ? undefined : "single",
                      },
                      "push",
                    );
                  }}
                >
                  {source.name}
                </button>
              ))}
            {!homeSources.some((source) => source.enabled) && (
              <span className="muted">还没有启用的漫画源</span>
            )}
          </div>
        )}
      {section === "categories" && current && (
        <div className="online-category-browser">
          {parts.map((part: any, i: number) => {
            const rawEntries: unknown[] = Array.isArray(part.items)
              ? part.items
              : Array.isArray(part.categories)
                ? part.categories
                : [];
            const entries = rawEntries.map((entry, index) => {
              if (entry && typeof entry === "object") return entry;
              return {
                label: entry,
                target: {
                  action: part.itemType === "search" ? "search" : "category",
                  keyword: entry,
                  param: part.categoryParams?.[index] ?? part.groupParam ?? null,
                },
              };
            });
            const partName = categoryDisplayLabel(part.name) || "分类";
            return (
              <section
                className="online-category-part"
                key={`${partName}:${i}`}
              >
                <h2>{partName}</h2>
                <div className="online-category-options">
                  {entries.map((entry, index: number) => {
                    const item =
                      entry && typeof entry === "object"
                        ? (entry as Record<string, any>)
                        : { label: entry };
                    const labelValue =
                      item.label ?? item.name ?? item.title ?? entry;
                    const label = categoryDisplayLabel(labelValue) || "分类";
                    const nested =
                      labelValue && typeof labelValue === "object"
                        ? (labelValue as Record<string, any>)
                        : undefined;
                    const rawTarget = item.target ?? nested?.target ?? {};
                    const target =
                      rawTarget && typeof rawTarget === "object"
                        ? rawTarget
                        : {};
                    const attributes =
                      target.attributes && typeof target.attributes === "object"
                        ? target.attributes
                        : target;
                    const keyword =
                      categoryDisplayLabel(attributes.keyword) || label;
                    const category =
                      categoryDisplayLabel(attributes.category) || keyword;
                    return (
                      <button
                        className="button secondary"
                        key={`${label}:${index}`}
                        onClick={() => {
                          if (
                            target.page === "search" ||
                            target.action === "search"
                          ) {
                            openSingleSearchPage(current.id, keyword);
                          } else {
                            go(
                              {
                                section: "categoryResults",
                                providerId: current.id,
                                searchMode: "single",
                                comicCategory: category,
                                comicCategoryParam: attributes.param ?? null,
                              },
                              "push",
                            );
                          }
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {current.categories?.enableRankingPage &&
            (current.rankingOptions || []).length > 0 && (
              <section className="online-category-part">
                <h2>排行</h2>
                <div className="online-category-options">
                  {current.rankingOptions.map((option, index) => (
                    <button
                      className="button secondary"
                      key={`${optionValue(option)}:${index}`}
                      onClick={() =>
                        go(
                          {
                            section: "categoryResults",
                            providerId: current.id,
                            comicCategory: "__ranking",
                            comicCategoryParam: optionValue(option),
                          },
                          "push",
                        )
                      }
                    >
                      {optionText(option)}
                    </button>
                  ))}
                </div>
              </section>
            )}
          {!parts.length && !current.categories?.enableRankingPage && (
            <p className="muted">此漫画源没有提供分类页。</p>
          )}
        </div>
      )}
      {section === "categoryResults" && current && (
        <div className="online-filters">
          <SourceOptions
            specs={current.categoryOptions}
            values={options}
            change={setOptions}
          />
        </div>
      )}
    </header>
  );
}

export function ComicExploreResults({
  section,
  scope,
  sourceId,
  title,
  categoryPageKey,
  activeExploreTab,
  displayCards,
  displayPageInfo,
  displayPage,
  displayJumpPage,
  displayBusy,
  displayError,
  displayResultLayout,
  displayResultMode,
  singleResultPage,
  isSingleSearchPage,
  isAggregateSearchPage,
  singleSearchPage,
  discoverLocatingProgress,
  discoverActiveSeek,
  discoverSeekError,
  singleSeekError,
  layoutProps,
  memory,
  openHubItem,
  openHubMenu,
  go,
  loadVisiblePage,
  updateSingleSearchPage,
  cancelSingleSearchJump,
  cancelDiscoverJump,
  seekSingleSearchPage,
  resetSingleSearchSeek,
  seekDiscoverPage,
  resetDiscoverSeek,
}: {
  section: string;
  scope: BrowseLocation;
  sourceId?: string;
  title: string;
  categoryPageKey: string;
  activeExploreTab?: ExploreTabInfo;
  displayCards: OnlineComic[];
  displayPageInfo?: ComicSearchPage;
  displayPage: number;
  displayJumpPage: string;
  displayBusy: boolean;
  displayError: string;
  displayResultLayout: "grid" | "archiveShelf" | "carousel";
  displayResultMode: "pagination" | "waterfall";
  singleResultPage: boolean;
  isSingleSearchPage: boolean;
  isAggregateSearchPage: boolean;
  singleSearchPage: SingleSearchPageState;
  discoverLocatingProgress?: { current: number; target: number };
  discoverActiveSeek?: string;
  discoverSeekError: string;
  singleSeekError?: string;
  layoutProps: LayoutProps;
  memory: BrowseMemory;
  openHubItem(item: HubCardItem): void;
  openHubMenu(item: HubCardItem, event: ReactMouseEvent): void;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
  loadVisiblePage(number: number, append?: boolean): void;
  updateSingleSearchPage(patch: Partial<SingleSearchPageState>): void;
  cancelSingleSearchJump(): void;
  cancelDiscoverJump(): void;
  seekSingleSearchPage(input: string): Promise<void>;
  resetSingleSearchSeek(): Promise<void>;
  seekDiscoverPage(input: string): Promise<void>;
  resetDiscoverSeek(): Promise<void>;
}) {
  const wallNavigation = {
    title,
    identity: `online-comics:${sourceId || ""}:${section}:${scope.search || ""}`,
    sourceKind: "online" as const,
    content: (
      <div className="comic-wall-navigation">
        <strong>{title}</strong>
        <nav aria-label="漫画页面">
          {["home", "favorites", "discover", "categories", "search"].map(
            (key) => (
              <button
                key={key}
                onClick={() =>
                  go(
                    {
                      section: key,
                      search: undefined,
                      ...(key === "search"
                        ? { comicSearchId: newComicSearchId() }
                        : {}),
                    },
                    "root",
                  )
                }
              >
                {
                  {
                    home: "首页",
                    favorites: "本地收藏",
                    discover: "发现",
                    categories: "分类",
                    search: "搜索",
                  }[key]
                }
              </button>
            ),
          )}
        </nav>
      </div>
    ),
    empty: {
      message: displayError || (displayBusy ? "正在加载漫画…" : "暂无漫画"),
      loading: displayBusy,
      action: () => loadVisiblePage(displayPage),
      actionLabel: "重试",
    },
  };

  return (
    <>
      {section === "discover" &&
      displayCards.length > 0 &&
      displayPageInfo?.sections?.some((part) => part.title) ? (
        <div className="comic-explore-sections">
          {displayPageInfo.sections.map((part, index) => (
            <section
              className="comic-explore-section"
              key={`${part.title}:${index}`}
            >
              {part.title && <h2>{part.title}</h2>}
              <ComicCards
                items={part.comics}
                open={openHubItem}
                contextMenu={openHubMenu}
                rich
                richWrap
              />
            </section>
          ))}
        </div>
      ) : (
        (displayCards.length > 0 ||
          (singleResultPage &&
            displayResultMode === "waterfall" &&
            displayPageInfo)) &&
        !["favorites", "history", "readLater"].includes(section) &&
        !isAggregateSearchPage && (
          <div
            className={`online-layout ${singleResultPage ? "is-single-result" : ""}`}
            key={`${section}:${section === "categoryResults" ? categoryPageKey : scope.comicSearchId || ""}:${singleResultPage && displayResultMode === "waterfall" ? "waterfall" : displayPage}:${scope.search || ""}:${displayResultLayout}`}
          >
            <ReadingResults
              props={layoutProps}
              layout={singleResultPage ? displayResultLayout : memory.layout}
              single={singleResultPage}
              alternate={
                !singleResultPage && memory.layout === "bravais" ? (
                  <ContentNavigationContext.Provider value={wallNavigation}>
                    <BravaisWall {...layoutProps} />
                  </ContentNavigationContext.Provider>
                ) : undefined
              }
            />
          </div>
        )
      )}
      {(displayCards.length > 0 ||
        (singleResultPage && Boolean(singleSearchPage.activeSeek)) ||
        (section === "discover" && Boolean(discoverActiveSeek))) &&
        !isAggregateSearchPage &&
        !["favorites", "readLater", "following", "downloads", "history"].includes(
          section,
        ) &&
        !(
          section === "discover" &&
          activeExploreTab?.type === "singlePageWithMultiPart"
        ) &&
        !(singleResultPage && displayResultMode === "waterfall") && (
          <ReadingPagination
            page={displayPage}
            maxPage={
              singleResultPage
                ? (singleSearchPage.maxPage ?? displayPageInfo?.maxPage)
                : displayPageInfo?.maxPage
            }
            busy={displayBusy}
            hasMore={
              (singleResultPage
                ? (singleSearchPage.maxPage ?? displayPageInfo?.maxPage)
                : displayPageInfo?.maxPage) != null
                ? displayPage <
                  ((singleResultPage
                    ? (singleSearchPage.maxPage ?? displayPageInfo?.maxPage)
                    : displayPageInfo?.maxPage) ?? 0)
                : displayPageInfo?.next !== null
            }
            jump={displayJumpPage}
            changeJump={
              singleResultPage
                ? (value) => updateSingleSearchPage({ jumpPage: value })
                : undefined
            }
            go={(number) => loadVisiblePage(number)}
            locatingProgress={
              singleResultPage
                ? singleSearchPage.locatingProgress
                : discoverLocatingProgress
            }
            onCancelJump={
              singleResultPage ? cancelSingleSearchJump : cancelDiscoverJump
            }
            jumpError={
              singleResultPage
                ? singleSearchPage.jumpError ||
                  (displayResultMode === "pagination"
                    ? singleSearchPage.error
                    : "")
                : undefined
            }
            seek={
              singleResultPage &&
              isSingleSearchPage &&
              singleSearchPage.pageInfo?.seekable
                ? ({
                    activeSeek: singleSearchPage.activeSeek,
                    busy: displayBusy,
                    onSeek: (input) => void seekSingleSearchPage(input),
                    onReset: () => void resetSingleSearchSeek(),
                    error: singleSeekError,
                  } satisfies ReadingSeekControls)
                : section === "discover" && displayPageInfo?.seekable
                  ? ({
                      activeSeek: discoverActiveSeek,
                      busy: displayBusy,
                      onSeek: (input) => void seekDiscoverPage(input),
                      onReset: () => void resetDiscoverSeek(),
                      error: discoverSeekError,
                    } satisfies ReadingSeekControls)
                  : undefined
            }
          />
        )}
    </>
  );
}

export function ComicBrowseSection({
  ctrl,
  scope,
  memory,
  remember,
}: {
  ctrl: ReturnType<typeof useOnlineComicsController>;
  scope: BrowseLocation;
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
}) {
  const showEmptyNotice =
    !ctrl.displayBusy &&
    !ctrl.displayError &&
    !ctrl.displayCards.length &&
    ctrl.section !== "categories" &&
    !ctrl.isAggregateSearchPage &&
    !(ctrl.section === "search" && !scope.search) &&
    !(
      (ctrl.section === "favorites" &&
        (ctrl.localFavorites.length || ctrl.onlineFavorites.length)) ||
      (ctrl.section === "readLater" && ctrl.laterItems.length) ||
      (ctrl.section === "history" &&
        (ctrl.onlineHistory.length || ctrl.localRecent.length))
    );

  return (
    <>
      <ComicCollectionsView
        section={ctrl.section}
        onlineHistory={ctrl.onlineHistory}
        localRecent={ctrl.localRecent}
        onlineFavorites={ctrl.onlineFavorites}
        localFavorites={ctrl.localFavorites}
        laterItems={ctrl.laterItems}
        follows={ctrl.follows}
        memory={memory}
        remember={remember}
        reducedMotion={ctrl.reducedMotion}
        openHubItem={ctrl.openHubItem}
        openHubMenu={ctrl.openHubMenu}
        run={ctrl.run}
        refresh={ctrl.refresh}
        removeHistoryItem={ctrl.removeHistoryItem}
        setLater={ctrl.setLater}
      />
      {showEmptyNotice && (
        <div className="online-empty">
          <p>
            {ctrl.section === "downloads"
              ? ctrl.downloadsView.downloadSearchTerms.length
                ? "没有匹配的已下载漫画"
                : "此来源暂无已下载漫画"
              : !ctrl.sources.length
                ? "还没有漫画源。请从漫画首页的漫画源入口安装。"
                : "暂无漫画"}
          </p>
        </div>
      )}
      {ctrl.isAggregateSearchPage && (
        <ComicAggregateResults
          searchQuery={scope.search || ""}
          aggregateBusy={ctrl.aggregateBusy}
          aggregateTotal={ctrl.aggregateTotal}
          aggregateGroups={ctrl.aggregateGroups}
          aggregateFailures={ctrl.aggregateFailures}
          aggregateRetrying={ctrl.aggregateRetrying}
          retryAggregateSource={ctrl.retryAggregateSource}
          openSingleSearchPage={ctrl.openSingleSearchPage}
          openHubItem={ctrl.openHubItem}
          openHubMenu={ctrl.openHubMenu}
        />
      )}
      {ctrl.singleResultPage && ctrl.displayResultMode === "waterfall" && (
        <ComicWaterfallStartSection
          state={ctrl.singleSearchPage}
          onLoadPrevious={() => ctrl.loadPreviousWaterfallPage(true)}
        />
      )}
      <ComicExploreResults
        section={ctrl.section}
        scope={scope}
        sourceId={ctrl.sourceId}
        title={ctrl.title}
        categoryPageKey={ctrl.categoryPageKey}
        activeExploreTab={ctrl.activeExploreTab}
        displayCards={ctrl.displayCards}
        displayPageInfo={ctrl.displayPageInfo}
        displayPage={ctrl.displayPage}
        displayJumpPage={ctrl.displayJumpPage}
        displayBusy={ctrl.displayBusy}
        displayError={ctrl.displayError}
        displayResultLayout={ctrl.displayResultLayout}
        displayResultMode={ctrl.displayResultMode}
        singleResultPage={ctrl.singleResultPage}
        isSingleSearchPage={ctrl.isSingleSearchPage}
        isAggregateSearchPage={ctrl.isAggregateSearchPage}
        singleSearchPage={ctrl.singleSearchPage}
        discoverLocatingProgress={ctrl.discoverLocatingProgress}
        discoverActiveSeek={ctrl.discoverActiveSeek}
        discoverSeekError={ctrl.discoverSeekError}
        singleSeekError={ctrl.singleSeekError}
        layoutProps={ctrl.layoutProps}
        memory={memory}
        openHubItem={ctrl.openHubItem}
        openHubMenu={ctrl.openHubMenu}
        go={ctrl.go}
        loadVisiblePage={(number, append) =>
          void ctrl.loadVisiblePage(number, append)
        }
        updateSingleSearchPage={ctrl.updateSingleSearchPage}
        cancelSingleSearchJump={ctrl.cancelSingleSearchJump}
        cancelDiscoverJump={ctrl.cancelDiscoverJump}
        seekSingleSearchPage={ctrl.seekSingleSearchPage}
        resetSingleSearchSeek={ctrl.resetSingleSearchSeek}
        seekDiscoverPage={ctrl.seekDiscoverPage}
        resetDiscoverSeek={ctrl.resetDiscoverSeek}
      />
      {ctrl.singleResultPage && ctrl.displayResultMode === "waterfall" && (
        <ComicWaterfallControlsSection
          state={ctrl.singleSearchPage}
          hasMore={
            ctrl.singleSearchPage.maxPage != null
              ? ctrl.singleSearchPage.endPage < ctrl.singleSearchPage.maxPage
              : ctrl.displayPageInfo?.next !== null
          }
          onChangeJump={(value) =>
            ctrl.updateSingleSearchPage({ jumpPage: value })
          }
          onGo={(number) => void ctrl.loadVisiblePage(number)}
          onLoadMore={() =>
            void ctrl.loadVisiblePage(ctrl.singleSearchPage.endPage + 1, true)
          }
          onCancelJump={ctrl.cancelSingleSearchJump}
          seek={
            ctrl.isSingleSearchPage && ctrl.singleSearchPage.pageInfo?.seekable
              ? {
                  activeSeek: ctrl.singleSearchPage.activeSeek,
                  busy: ctrl.displayBusy,
                  onSeek: (input) => void ctrl.seekSingleSearchPage(input),
                  onReset: () => void ctrl.resetSingleSearchSeek(),
                  error: ctrl.singleSeekError,
                }
              : undefined
          }
        />
      )}
    </>
  );
}
