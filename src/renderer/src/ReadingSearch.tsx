import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronDown, Pin, PinOff, X } from "lucide-react";
import { orderReadingSearchHistory } from "../../shared/readingSearch";
import type {
  ReadingResultLayout,
  ReadingResultMode,
} from "../../shared/readingSearch";
export function useReadingSearchPanel(route: {
  section: string;
  remoteId?: string;
  mode?: string;
  sourceId?: string;
  pageId?: string;
}) {
  const [searchPanelVisible, setSearchPanelVisible] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null),
    searchPanel = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const clearSearchPanelHideTimer = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const scheduleSearchPanelAutoHide = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const panel = searchPanel.current;
      if (!panel?.matches(":hover") && !panel?.contains(document.activeElement))
        setSearchPanelVisible(false);
    }, 500);
  }, []);
  useEffect(() => {
    clearSearchPanelHideTimer();
    setSearchPanelVisible(false);
    if (
      route.section === "search" &&
      route.mode === "aggregate" &&
      !route.remoteId
    ) {
      const frame = requestAnimationFrame(() => searchInput.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [route.section, route.remoteId, route.mode, route.sourceId, route.pageId]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        route.mode === "single" &&
        searchPanelVisible &&
        !event.defaultPrevented &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        clearSearchPanelHideTimer();
        setSearchPanelVisible(false);
        return;
      }

      if (
        route.section !== "search" ||
        route.remoteId ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "f"
      )
        return;
      event.preventDefault();
      clearSearchPanelHideTimer();
      setSearchPanelVisible(true);
      requestAnimationFrame(() => searchInput.current?.focus());
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [
    route.section,
    route.remoteId,
    route.mode,
    searchPanelVisible,
    clearSearchPanelHideTimer,
  ]);
  useEffect(() => () => clearSearchPanelHideTimer(), []);
  const onSearchPointerMove = (event: {
    clientY: number;
    target: EventTarget | null;
  }) => {
    if (route.section !== "search" || route.remoteId || route.mode !== "single")
      return;
    if (event.clientY <= 42) {
      clearSearchPanelHideTimer();
      setSearchPanelVisible(true);
    } else if (searchPanelVisible) {
      const panel = searchPanel.current;
      if (panel?.matches(":hover") || panel?.contains(document.activeElement))
        clearSearchPanelHideTimer();
      else scheduleSearchPanelAutoHide();
    }
  };
  const onSearchPointerDown = (event: { target: EventTarget | null }) => {
    if (
      route.mode === "single" &&
      searchPanelVisible &&
      !searchPanel.current?.contains(event.target as Node)
    ) {
      clearSearchPanelHideTimer();
      setSearchPanelVisible(false);
    }
  };
  return {
    searchPanelVisible,
    setSearchPanelVisible,
    searchInput,
    searchPanel,
    clearSearchPanelHideTimer,
    scheduleSearchPanelAutoHide,
    onSearchPointerMove,
    onSearchPointerDown,
  };
}
export function ReadingSearchPanel({
  kind,
  mode,
  sourceName,
  query,
  change,
  submit,
  clear,
  hasQuery,
  canSearch,
  visible,
  inputRef,
  panelRef,
  sources,
  selected,
  select,
  extra,
  children,
}: {
  kind: string;
  mode: "single" | "aggregate";
  sourceName?: string;
  query: string;
  change(value: string): void;
  submit(): void;
  clear(): void;
  hasQuery: boolean;
  canSearch: boolean;
  visible: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  sources: { id: string; name: string }[];
  selected: string[];
  select(ids: string[]): void;
  extra?: ReactNode;
  children?: ReactNode;
}) {
  const all =
    sources.length > 0 && sources.every((s) => selected.includes(s.id));
  return (
    <div
      ref={panelRef}
      inert={mode === "single" && hasQuery && !visible}
      aria-hidden={mode === "single" && hasQuery && !visible}
      className={`comic-search-panel ${mode === "aggregate" || !hasQuery ? "is-inline is-visible" : visible ? "is-visible" : ""}`}
    >
      <div className="comic-search-panel-content">
        <form
          className="online-row comic-search-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <input
            ref={inputRef}
            aria-label={
              mode === "single" ? `搜索当前${kind}源` : `聚合搜索${kind}`
            }
            placeholder={
              mode === "single"
                ? `搜索 ${sourceName || "当前源"}`
                : `搜索所有已选${kind}源`
            }
            value={query}
            onChange={(event) => change(event.target.value)}
          />
          <button className="button primary" disabled={!canSearch}>
            搜索
          </button>
          {hasQuery && (
            <button type="button" className="text-button" onClick={clear}>
              清除
            </button>
          )}
        </form>
        {mode === "aggregate" && (
          <>
            <div
              className="comic-source-pills online-source-selector"
              aria-label={`参与聚合搜索的${kind}源`}
            >
              {sources.map((source) => (
                <label className="comic-source-check" key={source.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(source.id)}
                    onChange={(event) =>
                      select(
                        event.target.checked
                          ? [...new Set([...selected, source.id])]
                          : selected.filter((id) => id !== source.id),
                      )
                    }
                  />
                  {source.name}
                </label>
              ))}
              {!sources.length && (
                <span className="muted">还没有启用可搜索的{kind}源</span>
              )}
            </div>
            <label className="comic-aggregate-toggle comic-search-mode-toggle">
              <input
                type="checkbox"
                aria-label={all ? `取消全选${kind}源` : `全选${kind}源`}
                checked={all}
                disabled={!sources.length}
                onChange={(event) =>
                  select(event.target.checked ? sources.map((s) => s.id) : [])
                }
              />
              全选
            </label>
          </>
        )}
        {mode === "single" && extra}
        {children}
      </div>
    </div>
  );
}
export function ReadingSearchHistory({
  terms,
  pinned,
  collapsed,
  toggle,
  togglePin,
  clear,
  remove,
  submit,
  disabled = false,
}: {
  terms: string[];
  pinned: string[];
  collapsed: boolean;
  toggle(): void;
  togglePin(term: string): void;
  clear(): void;
  remove(term: string): void;
  submit(term: string): void;
  disabled?: boolean;
}) {
  const orderedTerms = orderReadingSearchHistory(terms, pinned);
  return (
    <section className="comic-search-history" aria-label="搜索历史">
      <div className="comic-search-history-heading">
        <button
          type="button"
          className="comic-search-history-toggle"
          aria-expanded={!collapsed}
          onClick={toggle}
        >
          <ChevronDown className={collapsed ? "is-collapsed" : ""} size={16} />
          <strong>搜索历史</strong>
          <span>{orderedTerms.length}</span>
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!orderedTerms.length}
          onClick={clear}
        >
          清除全部
        </button>
      </div>
      {!collapsed &&
        (orderedTerms.length ? (
          <div className="comic-search-history-list">
            {orderedTerms.map((term) => {
              const isPinned = pinned.includes(term);
              return (
                <div className="comic-search-history-item" key={term}>
                  <button
                    type="button"
                    className="comic-search-history-term"
                    disabled={disabled}
                    onClick={() => submit(term)}
                  >
                    {term}
                  </button>
                  <button
                    type="button"
                    className={`comic-search-history-pin${isPinned ? " is-pinned" : ""}`}
                    aria-label={`${isPinned ? "取消收藏" : "收藏"}搜索记录：${term}`}
                    title={isPinned ? "取消收藏并置后" : "收藏并固定在前面"}
                    aria-pressed={isPinned}
                    onClick={() => togglePin(term)}
                  >
                    {isPinned ? <Pin size={14} /> : <PinOff size={14} />}
                  </button>
                  <button
                    type="button"
                    className="comic-search-history-remove"
                    aria-label={`删除搜索历史：${term}`}
                    onClick={() => remove(term)}
                  >
                    <X size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="comic-search-history-empty">暂无搜索历史</p>
        ))}
    </section>
  );
}
export function ReadingResultControls({
  layout,
  mode,
  changeLayout,
  changeMode,
}: {
  layout: ReadingResultLayout;
  mode: ReadingResultMode;
  changeLayout(layout: ReadingResultLayout): void;
  changeMode(mode: ReadingResultMode): void;
}) {
  return (
    <div className="comic-result-controls">
      <label>
        布局
        <select
          aria-label="单源结果布局"
          value={layout}
          onChange={(event) =>
            changeLayout(event.target.value as ReadingResultLayout)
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
          value={mode}
          onChange={(event) =>
            changeMode(event.target.value as ReadingResultMode)
          }
        >
          <option value="pagination">分页</option>
          <option value="waterfall">瀑布流</option>
        </select>
      </label>
    </div>
  );
}

export interface ReadingSeekControls {
  activeSeek?: string;
  busy: boolean;
  onSeek(input: string): void;
  onReset?(): void;
  error?: string;
}

const SEEK_PRESETS = [
  { label: "1月前", value: "1m" },
  { label: "3月前", value: "3m" },
  { label: "1年前", value: "1y" },
] as const;

export function ReadingSeekBar({
  activeSeek,
  busy,
  onSeek,
  onReset,
  error,
}: ReadingSeekControls) {
  const [draft, setDraft] = useState("");
  return (
    <div className="comic-seek-bar" aria-label="按日期或时间偏移定位">
      <div className="comic-seek-presets">
        {SEEK_PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className="text-button comic-seek-preset"
            disabled={busy}
            onClick={() => onSeek(preset.value)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <form
        className="comic-seek-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSeek(draft);
        }}
      >
        <label>
          日期/偏移
          <input
            type="text"
            value={draft}
            placeholder="如 2024-06 / 3m"
            aria-label="输入日期或时间偏移（例如 2024-06 或 3m）"
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <button
          className="button secondary"
          disabled={busy || !draft.trim()}
        >
          定位
        </button>
      </form>
      {activeSeek && (
        <span className="comic-seek-active">
          已定位：{activeSeek}
          {onReset && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={onReset}
            >
              回到最新
            </button>
          )}
        </span>
      )}
      {error && (
        <span className="comic-seek-error" role="alert" title={error}>
          {error}
        </span>
      )}
    </div>
  );
}

export function ReadingPagination({
  page,
  maxPage,
  busy,
  hasMore,
  jump,
  changeJump,
  go,
  locatingProgress,
  onCancelJump,
  jumpError,
  seek,
}: {
  page: number;
  maxPage?: number;
  busy: boolean;
  hasMore: boolean;
  jump?: string;
  changeJump?(value: string): void;
  go(page: number): void;
  locatingProgress?: { current: number; target: number };
  onCancelJump?(): void;
  jumpError?: string;
  seek?: ReadingSeekControls;
}) {
  return (
    <footer className="online-pagination">
      <div className="online-pagination-row">
        <button
          className="button secondary"
          disabled={busy || page <= 1}
          onClick={() => go(page - 1)}
        >
          上一页
        </button>
        <span>
          第 {page} 页{maxPage ? ` / ${maxPage}` : ""}
        </span>
        {changeJump && (
          <form
            className="comic-page-jump"
            onSubmit={(event) => {
              event.preventDefault();
              const target = Math.max(1, Math.floor(Number(jump) || 1));
              go(maxPage ? Math.min(target, maxPage) : target);
            }}
          >
            <label>
              跳至
              <input
                type="number"
                min="1"
                max={maxPage}
                value={jump || ""}
                onChange={(event) => changeJump(event.target.value)}
                aria-label="跳转到搜索结果页"
              />
              页
            </label>
            <button className="button secondary" disabled={!jump}>
              跳转
            </button>
          </form>
        )}
        <button
          className="button secondary"
          disabled={busy || !hasMore}
          onClick={() => go(page + 1)}
        >
          下一页
        </button>
        {busy && locatingProgress && (
          <span className="comic-locating-progress" role="status">
            {`正在逐页定位（第 ${locatingProgress.current} / ${locatingProgress.target} 页）…`}
          </span>
        )}
        {busy && locatingProgress && onCancelJump && (
          <button
            type="button"
            className="text-button"
            onClick={onCancelJump}
          >
            取消
          </button>
        )}
      </div>
      {jumpError && (
        <span className="comic-jump-error" role="alert" title={jumpError}>
          {jumpError}
        </span>
      )}
      {seek && <ReadingSeekBar {...seek} />}
    </footer>
  );
}

type WaterfallState = {
  startPage: number;
  endPage: number;
  cards: unknown[];
  maxPage?: number;
  busy: boolean;
  jumpPage: string;
  loadingOperation?: string;
  locatingProgress?: { current: number; target: number };
  activeSeek?: string;
  error: string;
  beforeError: string;
  afterError: string;
  beforePaused: boolean;
  afterPaused: boolean;
  jumpError: string;
  failedPage?: number;
};
export function ReadingWaterfallStart({
  state,
  load,
}: {
  state: WaterfallState;
  load(): void;
}) {
  return (
    <div className="comic-waterfall-start" role="status">
      {state.startPage > 1 && (
        <>
          {state.loadingOperation === "prepend" ? (
            <span>正在加载上一页…</span>
          ) : (
            (state.beforeError || state.beforePaused) && (
              <button
                className="text-button"
                disabled={state.busy}
                onClick={load}
              >
                {state.beforeError
                  ? "重试加载上一页"
                  : "上一页无新增结果，继续向前加载"}
              </button>
            )
          )}
          {state.beforeError && <span role="alert">{state.beforeError}</span>}
        </>
      )}
    </div>
  );
}
export function ReadingWaterfallControls({
  state,
  hasMore,
  changeJump,
  go,
  load,
  onCancelJump,
  seek,
}: {
  state: WaterfallState;
  hasMore: boolean;
  changeJump(value: string): void;
  go(page: number): void;
  load(): void;
  onCancelJump?(): void;
  seek?: ReadingSeekControls;
}) {
  const locating = state.loadingOperation === "jump";
  const showRetry =
    Boolean(state.jumpError) &&
    !state.jumpError.includes("单次最多向后定位");
  return (
    <div className="comic-waterfall-status" role="status">
      <div className="comic-waterfall-status-row">
        <span>{`已加载第 ${state.startPage}–${state.endPage} 页${state.maxPage != null ? ` / ${state.maxPage}` : "（总页数未知）"}，共 ${state.cards.length} 条${!hasMore ? (state.startPage === 1 ? " · 已加载全部结果" : " · 已到末页") : ""}`}</span>
        {state.busy && (
          <span>
            {locating && state.locatingProgress
              ? `正在逐页定位（第 ${state.locatingProgress.current} / ${state.locatingProgress.target} 页）…`
              : locating
                ? "正在定位…"
                : "正在加载…"}
          </span>
        )}
        {state.busy && locating && onCancelJump && (
          <button
            type="button"
            className="text-button"
            onClick={onCancelJump}
          >
            取消
          </button>
        )}
        {state.afterError && (
          <span role="alert" title={state.afterError}>
            {state.afterError}
          </span>
        )}
        {hasMore && (state.afterError || state.afterPaused) && (
          <button className="text-button" disabled={state.busy} onClick={load}>
            {state.afterError ? "重试加载" : "本页无新增结果，继续加载"}
          </button>
        )}
        <form
          className="comic-page-jump"
          onSubmit={(event) => {
            event.preventDefault();
            const page = Math.max(1, Math.floor(Number(state.jumpPage) || 1));
            go(state.maxPage ? Math.min(page, state.maxPage) : page);
          }}
        >
          <label>
            跳至{" "}
            <input
              type="number"
              min="1"
              max={state.maxPage}
              value={state.jumpPage}
              aria-label="跳转到搜索结果页"
              onChange={(event) => changeJump(event.target.value)}
            />{" "}
            页
          </label>
          <button className="button secondary" disabled={!state.jumpPage}>
            跳转
          </button>
        </form>
      </div>
      {state.jumpError && (
        <div className="comic-waterfall-error-row">
          <span className="comic-jump-error" role="alert" title={state.jumpError}>
            {state.jumpError}
          </span>
          {showRetry && (
            <button
              className="text-button"
              disabled={state.busy}
              onClick={() => go(state.failedPage ?? Number(state.jumpPage))}
            >
              重试定位
            </button>
          )}
        </div>
      )}
      {seek && <ReadingSeekBar {...seek} />}
    </div>
  );
}
