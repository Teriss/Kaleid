import { useMemo, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import {
  ArrowDownUp,
  ArrowRight,
  Bell,
  BookmarkPlus,
  Copy,
  Download,
  FolderOpen,
  Heart,
  Info,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory, MediaItem } from "../../../shared/types";
import type {
  ComicDownloadTask,
  ComicFollowState,
  ComicSourceInfo,
  OnlineComic,
} from "../../../shared/onlineComics";
import SourceOrderList from "../SourceOrderList";
import {
  HomeSectionToggle,
  ReadingHomeSearch,
  type DownloadQueueGroup,
  type HubMenuItem,
} from "../ReadingHub";
import { report, useApp } from "../store";
import {
  ComicCards,
  ComicCollectionResults,
  api,
  comicId,
  hub,
  isOnlineComic,
  newComicSearchId,
  refOf,
  type HubCardItem,
} from "./shared";
import { useOnlineComicsStore, type ComicSourceSort } from "./store";

export function ComicHomeView({
  sources,
  homeSources,
  sourceQuickMenuRef,
  sourceQuickBusy,
  onlineHistory,
  localRecent,
  laterItems,
  laterIds,
  localLibrary,
  follows,
  followItems,
  downloaded,
  latestDownloadedCards,
  downloadQueueGroups,
  busy,
  go,
  resumeSearch,
  local,
  openLocal,
  openHubItem,
  readDownloaded,
  setLater,
  openHubMenu,
  setQuickSourceEnabled,
  setAllQuickSourcesEnabled,
  reorderHomeSources,
  checkFollowing,
}: {
  sources: ComicSourceInfo[];
  homeSources: ComicSourceInfo[];
  sourceQuickMenuRef: RefObject<HTMLDivElement | null>;
  sourceQuickBusy: boolean;
  onlineHistory: OnlineComic[];
  localRecent: MediaItem[];
  laterItems: HubCardItem[];
  laterIds: Set<string>;
  localLibrary: MediaItem[];
  follows: ComicFollowState[];
  followItems: OnlineComic[];
  downloaded: OnlineComic[];
  latestDownloadedCards: OnlineComic[];
  downloadQueueGroups: DownloadQueueGroup[];
  busy: boolean;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
  resumeSearch(): boolean;
  local(): void;
  openLocal(item: MediaItem): void;
  openHubItem(item: HubCardItem): void;
  readDownloaded(comic: OnlineComic): Promise<void>;
  setLater(item: HubCardItem, value: boolean): Promise<void>;
  openHubMenu(item: HubCardItem, event: ReactMouseEvent): void;
  setQuickSourceEnabled(
    source: ComicSourceInfo,
    enabled: boolean,
  ): Promise<void>;
  setAllQuickSourcesEnabled(enabled: boolean): Promise<void>;
  reorderHomeSources(
    draggedId: string,
    targetId: string,
    insertAfter: boolean,
  ): void;
  checkFollowing(): Promise<void>;
}) {
  const sourceQuickMenuOpen = useOnlineComicsStore(
    (s) => s.sourceQuickMenuOpen,
  );
  const toggleSourceQuickMenuOpen = useOnlineComicsStore(
    (s) => s.toggleSourceQuickMenuOpen,
  );
  const sourceSort = useOnlineComicsStore((s) => s.sourceSort);
  const setSourceSort = useOnlineComicsStore((s) => s.setSourceSort);
  const sourceOrder = useOnlineComicsStore((s) => s.sourceOrder);
  const setSourceOrder = useOnlineComicsStore((s) => s.setSourceOrder);
  const collapsedHome = useOnlineComicsStore((s) => s.collapsedHome);
  const toggleHomeSection = useOnlineComicsStore((s) => s.toggleHomeSection);
  const setDownloadQueueOpen = useOnlineComicsStore(
    (s) => s.setDownloadQueueOpen,
  );

  const homeItems = (items: OnlineComic[], locals: MediaItem[]) =>
    [...items, ...locals].slice(0, 10);

  return (
    <main className="comic-home">
      <ReadingHomeSearch
        kind="漫画"
        open={() =>
          resumeSearch() ||
          go(
            {
              section: "search",
              search: undefined,
              searchMode: "aggregate",
              comicSearchId: newComicSearchId(),
            },
            "root",
          )
        }
      />
      <section className="comic-home-row comic-home-sources">
        <div className="comic-home-heading">
          <button
            className="text-button comic-source-management-entry"
            onClick={() => go({ section: "sourceManager" }, "push")}
          >
            漫画源{" "}
            <span>{sources.filter((source) => source.enabled).length}</span>
            <ArrowRight size={14} />
          </button>
          <span className="spacer" />
          <div className="comic-source-tools" ref={sourceQuickMenuRef}>
            <button
              type="button"
              className="icon-button comic-source-tools-trigger"
              aria-label="漫画源排序与激活"
              title="漫画源排序与激活"
              aria-haspopup="dialog"
              aria-expanded={sourceQuickMenuOpen}
              onClick={toggleSourceQuickMenuOpen}
            >
              <ArrowDownUp size={16} />
            </button>
            {sourceQuickMenuOpen && (
              <div
                className="comic-source-tools-menu"
                role="dialog"
                aria-label="漫画源排序与激活"
              >
                <label className="comic-source-sort-control">
                  <span>排序方式</span>
                  <select
                    value={sourceSort}
                    onChange={(event) => {
                      const value = event.target.value as ComicSourceSort;
                      if (value === "custom" && !sourceOrder.length) {
                        setSourceOrder(homeSources.map((source) => source.id));
                      }
                      setSourceSort(value);
                    }}
                  >
                    <option value="default">默认顺序</option>
                    <option value="name-asc">名称升序</option>
                    <option value="name-desc">名称降序</option>
                    <option value="custom">自定义</option>
                  </select>
                </label>
                <div className="comic-source-bulk-actions">
                  <button
                    type="button"
                    disabled={
                      sourceQuickBusy ||
                      sources.every((source) => source.enabled)
                    }
                    onClick={() => void setAllQuickSourcesEnabled(true)}
                  >
                    全部激活
                  </button>
                  <button
                    type="button"
                    disabled={
                      sourceQuickBusy ||
                      sources.every((source) => !source.enabled)
                    }
                    onClick={() => void setAllQuickSourcesEnabled(false)}
                  >
                    全部停用
                  </button>
                </div>
                <SourceOrderList
                  items={homeSources}
                  idPrefix="comic"
                  disabled={sourceQuickBusy}
                  emptyText="还没有安装漫画源。"
                  onToggle={(source, enabled) => {
                    void setQuickSourceEnabled(source, enabled);
                  }}
                  onReorder={reorderHomeSources}
                />
              </div>
            )}
          </div>
        </div>
        <div className="comic-source-pills">
          {homeSources
            .filter((source) => source.enabled)
            .map((source) => (
              <button
                key={source.id}
                onClick={() => {
                  localStorage.setItem("comic:active-source", source.id);
                  go({ section: "discover", providerId: source.id }, "push");
                }}
              >
                {source.name}
              </button>
            ))}
          {!sources.some((source) => source.enabled) && (
            <span className="muted">还没有启用的源，请进入管理页安装。</span>
          )}
        </div>
      </section>
      <section
        className={`comic-home-row ${collapsedHome.history ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title="最近阅读"
            count={onlineHistory.length + localRecent.length}
            collapsed={!!collapsedHome.history}
            onClick={() => toggleHomeSection("history")}
          />
          <button
            className="text-button"
            onClick={() => go({ section: "history" }, "push")}
          >
            查看全部 <ArrowRight size={14} />
          </button>
        </div>
        {!collapsedHome.history && (
          <ComicCards
            items={homeItems(onlineHistory, localRecent)}
            open={openHubItem}
            toggleLater={setLater}
            laterIds={laterIds}
            contextMenu={openHubMenu}
          />
        )}
      </section>
      <section
        className={`comic-home-row ${laterItems.length ? "" : "is-empty"} ${collapsedHome.readLater ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title="稍后阅读"
            count={laterItems.length}
            collapsed={!!collapsedHome.readLater}
            onClick={() => toggleHomeSection("readLater")}
          />
          <button
            className="text-button"
            onClick={() => go({ section: "readLater" }, "push")}
          >
            查看全部 <ArrowRight size={14} />
          </button>
        </div>
        {!collapsedHome.readLater && (
          <ComicCards
            items={laterItems.slice(0, 10)}
            open={openHubItem}
            toggleLater={setLater}
            laterIds={laterIds}
            contextMenu={openHubMenu}
            rich
          />
        )}
      </section>
      <section
        className={`comic-home-row ${localLibrary.length ? "" : "is-empty"} ${collapsedHome.local ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title="本地漫画"
            count={localLibrary.length}
            collapsed={!!collapsedHome.local}
            onClick={() => toggleHomeSection("local")}
          />
          <button className="text-button" onClick={local}>
            浏览本地漫画 <ArrowRight size={14} />
          </button>
        </div>
        {!collapsedHome.local && (
          <ComicCards
            items={localLibrary.slice(0, 10)}
            open={openHubItem}
            toggleLater={setLater}
            laterIds={laterIds}
            contextMenu={openHubMenu}
          />
        )}
      </section>
      <section
        className={`comic-home-row ${follows.length ? "" : "is-empty"} ${collapsedHome.following ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title="追更"
            count={follows.length}
            collapsed={!!collapsedHome.following}
            onClick={() => toggleHomeSection("following")}
          />
          <button
            className="text-button"
            onClick={() => go({ section: "following" }, "push")}
          >
            查看全部 <ArrowRight size={14} />
          </button>
          <button
            className="text-button"
            disabled={busy || !follows.length}
            onClick={() => void checkFollowing()}
          >
            <RefreshCw size={14} /> 检查更新
          </button>
        </div>
        {!collapsedHome.following && follows.some((state) => state.error) && (
          <p className="muted">部分漫画源暂时无法检查；上次检查结果仍保留。</p>
        )}
        {!collapsedHome.following && (
          <ComicCards
            items={followItems.slice(0, 10)}
            open={openHubItem}
            toggleLater={setLater}
            laterIds={laterIds}
            contextMenu={openHubMenu}
            rich
          />
        )}
      </section>
      <section
        className={`comic-home-row ${downloaded.length ? "" : "is-empty"} ${collapsedHome.downloads ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title="已下载"
            count={downloaded.length}
            collapsed={!!collapsedHome.downloads}
            onClick={() => toggleHomeSection("downloads")}
          />
          <button
            className="text-button download-queue-trigger"
            onClick={() => setDownloadQueueOpen(true)}
          >
            下载中{" "}
            <span>
              {downloadQueueGroups.reduce(
                (count, group) => count + group.taskIds.length,
                0,
              )}
            </span>
          </button>
          <button
            className="text-button"
            onClick={() => go({ section: "downloads" }, "push")}
          >
            管理下载 <ArrowRight size={14} />
          </button>
        </div>
        {!collapsedHome.downloads && (
          <ComicCards
            items={latestDownloadedCards.slice(0, 10)}
            open={(item) =>
              isOnlineComic(item)
                ? void readDownloaded(item)
                : openLocal(item)
            }
            toggleLater={setLater}
            laterIds={laterIds}
            contextMenu={openHubMenu}
            rich
          />
        )}
      </section>
    </main>
  );
}

export function ComicCollectionsView({
  section,
  onlineHistory,
  localRecent,
  onlineFavorites,
  localFavorites,
  laterItems,
  follows,
  memory,
  remember,
  reducedMotion,
  openHubItem,
  openHubMenu,
  run,
  refresh,
  removeHistoryItem,
  setLater,
}: {
  section: string;
  onlineHistory: OnlineComic[];
  localRecent: MediaItem[];
  onlineFavorites: OnlineComic[];
  localFavorites: MediaItem[];
  laterItems: HubCardItem[];
  follows: ComicFollowState[];
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  reducedMotion: boolean;
  openHubItem(item: HubCardItem): void;
  openHubMenu(item: HubCardItem, event: ReactMouseEvent): void;
  run(operation: () => Promise<unknown>, reload?: boolean): Promise<void>;
  refresh(): Promise<void>;
  removeHistoryItem(item: HubCardItem): Promise<void>;
  setLater(item: HubCardItem, value: boolean): Promise<void>;
}) {
  const historyItems = useMemo(
    () => [...onlineHistory, ...localRecent],
    [onlineHistory, localRecent],
  );
  const favoriteItems = useMemo(
    () => [...onlineFavorites, ...localFavorites],
    [onlineFavorites, localFavorites],
  );

  return (
    <>
      {section === "history" && (
        <ComicCollectionResults
          collection="history"
          items={historyItems}
          memory={memory}
          remember={remember}
          open={openHubItem}
          contextMenu={openHubMenu}
          favorite={(item) => {
            if (isOnlineComic(item))
              void run(() => api().favorite(refOf(item), true));
            else void window.media.favorite(item.id, true).then(refresh);
          }}
          removeRecent={(item) => void run(() => removeHistoryItem(item))}
          reducedMotion={reducedMotion}
        />
      )}
      {section === "favorites" && (
        <ComicCollectionResults
          collection="favorites"
          items={favoriteItems}
          memory={memory}
          remember={remember}
          open={openHubItem}
          contextMenu={openHubMenu}
          favorite={(item) => {
            if (isOnlineComic(item))
              void run(() => api().favorite(refOf(item), false));
            else void window.media.favorite(item.id, false).then(refresh);
          }}
          reducedMotion={reducedMotion}
        />
      )}
      {section === "readLater" && (
        <ComicCollectionResults
          collection="readLater"
          items={laterItems}
          memory={memory}
          remember={remember}
          open={openHubItem}
          contextMenu={openHubMenu}
          favorite={(item) => {
            if (isOnlineComic(item))
              void run(() => api().favorite(refOf(item), true));
            else void window.media.favorite(item.id, true).then(refresh);
          }}
          removeRecent={(item) => void run(() => setLater(item, false))}
          reducedMotion={reducedMotion}
        />
      )}
      {section === "following" && follows.some((state) => state.error) && (
        <p className="muted">
          部分源未能检查更新；保留了上次检查结果。可在漫画主页手动重试。
        </p>
      )}
    </>
  );
}

export function buildComicHubMenuItems({
  item,
  tasks,
  follows,
  onlineFavorites,
  laterIds,
  open,
  run,
  setLater,
  refresh,
  toggleFollow,
}: {
  item: HubCardItem;
  tasks: ComicDownloadTask[];
  follows: ComicFollowState[];
  onlineFavorites: OnlineComic[];
  laterIds: Set<string>;
  open(comic: OnlineComic): void;
  run(operation: () => Promise<unknown>, reload?: boolean): Promise<void>;
  setLater(item: HubCardItem, value: boolean): Promise<void>;
  refresh(): Promise<void>;
  toggleFollow(comic: OnlineComic): Promise<void>;
}): HubMenuItem[] {
  const copyTitle = async (title: string) => {
    try {
      await window.media.copyText(title);
      useApp.getState().notify("已复制标题");
    } catch (error) {
      report(error);
    }
  };
  const later = laterIds.has(comicId(item));
  if (isOnlineComic(item)) {
    const itemTasks = tasks.filter(
      (task) =>
        task.sourceId === item.sourceId && task.comicId === item.comicId,
    );
    const followed = follows.some(
      (state) =>
        state.ref.sourceId === item.sourceId &&
        state.ref.comicId === item.comicId,
    );
    const favorite = onlineFavorites.some(
      (entry) =>
        entry.sourceId === item.sourceId && entry.comicId === item.comicId,
    );
    return [
      { label: "详情", Icon: Info, onSelect: () => open(item) },
      {
        label: "复制标题",
        Icon: Copy,
        onSelect: () => void copyTitle(item.title),
      },
      {
        label: favorite ? "移出收藏" : "添加到收藏",
        Icon: Heart,
        onSelect: () => void run(() => api().favorite(refOf(item), !favorite)),
      },
      {
        label: later ? "移出稍后阅读" : "稍后阅读",
        Icon: BookmarkPlus,
        onSelect: () => void run(() => setLater(item, !later)),
      },
      {
        label: followed ? "取消追更" : "追更",
        Icon: Bell,
        onSelect: () => void toggleFollow(item),
      },
      ...(itemTasks.length > 0
        ? [
            {
              label: "打开文件夹",
              Icon: FolderOpen,
              onSelect: () =>
                void api().revealDownload(itemTasks[0].id).catch(report),
            },
            {
              label: "删除下载",
              Icon: Trash2,
              danger: true,
              onSelect: () =>
                void (async () => {
                  try {
                    await Promise.all(
                      itemTasks.map((task) =>
                        api().downloadAction(task.id, "delete"),
                      ),
                    );
                    await api().removeHistory(refOf(item));
                    await hub().set(
                      "readLater",
                      {
                        kind: "online",
                        sourceId: item.sourceId,
                        comicId: item.comicId,
                      },
                      false,
                    );
                    await refresh();
                    useApp.getState().notify("已删除下载");
                  } catch (error) {
                    report(error);
                  }
                })(),
            },
          ]
        : [
            {
              label: "下载",
              Icon: Download,
              onSelect: () =>
                void (async () => {
                  try {
                    const value = await api().details(refOf(item));
                    const chapterIds = value.chapters.length
                      ? value.chapters.map((chapter) => chapter.id)
                      : [null];
                    await api().enqueue(refOf(item), chapterIds);
                    await refresh();
                    useApp.getState().notify("已加入下载队列");
                  } catch (error) {
                    report(error);
                  }
                })(),
            },
          ]),
    ];
  }
  return [
    {
      label: "复制标题",
      Icon: Copy,
      onSelect: () => void copyTitle(item.title),
    },
    {
      label: item.favorite ? "移出收藏" : "添加到收藏",
      Icon: Heart,
      onSelect: () =>
        void window.media.favorite(item.id, !item.favorite).then(refresh),
    },
    {
      label: later ? "移出稍后阅读" : "稍后阅读",
      Icon: BookmarkPlus,
      onSelect: () => void run(() => setLater(item, !later)),
    },
    {
      label: "打开文件夹",
      Icon: FolderOpen,
      onSelect: () => void window.media.reveal(item.id).catch(report),
    },
    {
      label: "删除",
      Icon: Trash2,
      danger: true,
      onSelect: () =>
        void (async () => {
          try {
            await window.media.trashFiles([item.id]);
            await window.media.removeRecent(item.id).catch(() => {});
            await hub()
              .set("readLater", { kind: "local", mediaId: item.id }, false)
              .catch(() => {});
            await refresh();
            useApp.getState().notify("已删除");
          } catch (error) {
            report(error);
          }
        })(),
    },
  ];
}
