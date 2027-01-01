import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { ArrowRight } from "lucide-react";
import type { ComicSourceInfo } from "../../../shared/onlineComics";
import {
  ReadingResultControls,
  ReadingSearchHistory,
  ReadingSearchPanel,
  ReadingWaterfallControls,
  ReadingWaterfallStart,
  type ReadingSeekControls,
} from "../ReadingSearch";
import {
  ComicCards,
  SourceOptions,
  type AggregateSearchFailure,
  type AggregateSearchGroup,
  type HubCardItem,
  type SingleSearchPageState,
} from "./shared";
import { useOnlineComicsStore } from "./store";

export function ComicSearchPanelView({
  searchMode,
  current,
  hasQuery,
  displaySearchQuery,
  displaySearchOptions,
  displayResultLayout,
  displayResultMode,
  singleResultPage,
  canSearch,
  visible,
  inputRef,
  panelRef,
  searchableSources,
  aggregateIds,
  selectAggregateIds,
  onQueryChange,
  onOptionsChange,
  onSubmit,
  onClear,
  onSaveResultPreference,
}: {
  searchMode: "single" | "aggregate";
  current?: ComicSourceInfo;
  hasQuery: boolean;
  displaySearchQuery: string;
  displaySearchOptions: unknown[];
  displayResultLayout: "grid" | "archiveShelf" | "carousel";
  displayResultMode: "pagination" | "waterfall";
  singleResultPage: boolean;
  canSearch: boolean;
  visible: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  searchableSources: ComicSourceInfo[];
  aggregateIds: string[];
  selectAggregateIds(ids: string[]): void;
  onQueryChange(value: string): void;
  onOptionsChange(values: unknown[]): void;
  onSubmit(rawQuery: string): void;
  onClear(): void;
  onSaveResultPreference(
    key: "layout" | "mode",
    value: "grid" | "archiveShelf" | "carousel" | "pagination" | "waterfall",
  ): void;
}) {
  const searchHistory = useOnlineComicsStore((s) => s.searchHistory);
  const pinnedSearchHistory = useOnlineComicsStore(
    (s) => s.pinnedSearchHistory,
  );
  const searchHistoryCollapsed = useOnlineComicsStore(
    (s) => s.searchHistoryCollapsed,
  );
  const setSearchHistoryCollapsed = useOnlineComicsStore(
    (s) => s.setSearchHistoryCollapsed,
  );
  const togglePinnedSearchHistory = useOnlineComicsStore(
    (s) => s.togglePinnedSearchHistory,
  );
  const clearSearchHistory = useOnlineComicsStore((s) => s.clearSearchHistory);
  const removeSearchHistoryItem = useOnlineComicsStore(
    (s) => s.removeSearchHistoryItem,
  );

  return (
    <ReadingSearchPanel
      kind="漫画"
      mode={searchMode}
      sourceName={current?.name}
      query={displaySearchQuery}
      change={onQueryChange}
      submit={() => onSubmit(displaySearchQuery)}
      clear={onClear}
      hasQuery={hasQuery}
      canSearch={canSearch}
      visible={visible}
      inputRef={inputRef}
      panelRef={panelRef}
      sources={searchableSources}
      selected={aggregateIds}
      select={selectAggregateIds}
      extra={
        current && (
          <div className="comic-search-extra-controls">
            <div className="online-filters">
              <SourceOptions
                specs={current.searchOptions}
                values={displaySearchOptions}
                change={onOptionsChange}
              />
            </div>
            {singleResultPage && (
              <ReadingResultControls
                layout={displayResultLayout}
                mode={displayResultMode}
                changeLayout={(value) =>
                  onSaveResultPreference("layout", value)
                }
                changeMode={(value) => onSaveResultPreference("mode", value)}
              />
            )}
          </div>
        )
      }
    >
      {!hasQuery && (
        <ReadingSearchHistory
          terms={searchHistory}
          pinned={pinnedSearchHistory}
          collapsed={searchHistoryCollapsed}
          toggle={() => setSearchHistoryCollapsed(!searchHistoryCollapsed)}
          togglePin={togglePinnedSearchHistory}
          clear={clearSearchHistory}
          remove={removeSearchHistoryItem}
          submit={onSubmit}
          disabled={!canSearch}
        />
      )}
    </ReadingSearchPanel>
  );
}

export function ComicAggregateResults({
  searchQuery,
  aggregateBusy,
  aggregateTotal,
  aggregateGroups,
  aggregateFailures,
  aggregateRetrying,
  retryAggregateSource,
  openSingleSearchPage,
  openHubItem,
  openHubMenu,
}: {
  searchQuery: string;
  aggregateBusy: boolean;
  aggregateTotal: number;
  aggregateGroups: AggregateSearchGroup[];
  aggregateFailures: AggregateSearchFailure[];
  aggregateRetrying: Set<string>;
  retryAggregateSource(source: ComicSourceInfo): Promise<void>;
  openSingleSearchPage(
    sourceId: string,
    keyword: string,
    options?: unknown[],
  ): void;
  openHubItem(item: HubCardItem): void;
  openHubMenu(item: HubCardItem, event: ReactMouseEvent): void;
}) {
  return (
    <div className="comic-aggregate-results">
      {aggregateFailures.length > 0 && (
        <details className="comic-aggregate-failures" role="status">
          <summary>
            <strong>
              {aggregateFailures.length === aggregateTotal
                ? "所选漫画源暂时无法完成搜索"
                : `${aggregateFailures.length} 个漫画源暂不可用`}
            </strong>
            <span>展开查看并重试</span>
          </summary>
          <div className="comic-aggregate-failure-list">
            {aggregateFailures.map((failure) => (
              <div
                className="comic-aggregate-failure"
                key={failure.source.id}
              >
                <span>
                  <strong>{failure.source.name}</strong>：{failure.error}
                </span>
                <button
                  className="text-button"
                  disabled={aggregateRetrying.has(failure.source.id)}
                  onClick={() => void retryAggregateSource(failure.source)}
                >
                  {aggregateRetrying.has(failure.source.id)
                    ? "重试中…"
                    : "重试"}
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
      {aggregateGroups.map((group) => (
        <section className="comic-aggregate-group" key={group.source.id}>
          <div className="comic-aggregate-heading">
            <button
              className="comic-aggregate-source-link"
              onClick={() =>
                openSingleSearchPage(group.source.id, searchQuery)
              }
            >
              <strong>{group.source.name}</strong>
              <span>{`${group.comics.length} 条预览`}</span>
              <ArrowRight size={15} />
            </button>
            <button
              className="text-button"
              onClick={() =>
                openSingleSearchPage(group.source.id, searchQuery)
              }
            >
              查看此源全部结果
            </button>
          </div>
          <ComicCards
            items={group.comics}
            open={openHubItem}
            contextMenu={openHubMenu}
            rich
            richWrap
          />
        </section>
      ))}
      {!aggregateBusy &&
        aggregateTotal > 0 &&
        !aggregateGroups.length &&
        !aggregateFailures.length && (
          <div className="online-empty">未找到漫画。</div>
        )}
      {!aggregateBusy &&
        aggregateTotal > aggregateFailures.length &&
        !aggregateGroups.length &&
        aggregateFailures.length > 0 && (
          <div className="online-empty">已成功搜索的漫画源均未找到结果。</div>
        )}
    </div>
  );
}

export function ComicWaterfallStartSection({
  state,
  onLoadPrevious,
}: {
  state: SingleSearchPageState;
  onLoadPrevious(): void;
}) {
  return <ReadingWaterfallStart state={state} load={onLoadPrevious} />;
}

export function ComicWaterfallControlsSection({
  state,
  hasMore,
  onChangeJump,
  onGo,
  onLoadMore,
  onCancelJump,
  seek,
}: {
  state: SingleSearchPageState;
  hasMore: boolean;
  onChangeJump(value: string): void;
  onGo(page: number): void;
  onLoadMore(): void;
  onCancelJump(): void;
  seek?: ReadingSeekControls;
}) {
  return (
    <ReadingWaterfallControls
      state={state}
      hasMore={hasMore}
      changeJump={onChangeJump}
      go={onGo}
      load={onLoadMore}
      onCancelJump={onCancelJump}
      seek={seek}
    />
  );
}
