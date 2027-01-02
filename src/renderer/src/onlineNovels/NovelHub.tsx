import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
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
  Search,
  Trash2,
} from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { BrowseMemory, MediaItem } from "../../../shared/types";
import type {
  NovelDownloadTask,
  NovelFollowState,
  NovelHubList,
  NovelSourceId,
  NovelSourceInfo,
  OnlineNovel,
} from "../../../shared/onlineNovels";
import type { QueryClient } from "@tanstack/react-query";
import { Cover } from "../components";
import SourceOrderList from "../SourceOrderList";
import downloadStyles from "../onlineComics/ComicDownloads.module.css";
import novelStyles from "./OnlineNovels.module.css";
import {
  HomeSectionToggle,
  ReadingHomeSearch,
  ReadingHubCards,
  type DownloadQueueGroup,
  type HubMenuItem,
} from "../ReadingHub";
import { queryKeys } from "../query";
import { act, report, useApp } from "../store";
import {
  api,
  isOnlineNovel,
  novelCardItem,
  NovelResults,
  refOf,
  sameNovel,
  type NovelCardItem,
  type NovelLibraryKey,
} from "./shared";
import { useOnlineNovelsStore } from "./store";

export function NovelHomeView({
  homeRef,
  quickMenuRef,
  sources,
  homeSources,
  sourceId,
  sourceBusy,
  lists,
  localItems,
  follows,
  followingBusy,
  latestDownloadedNovels,
  downloadQueueGroups,
  go,
  resumeSearch,
  local,
  open,
  openLocal,
  readDownloaded,
  openHubMenu,
  hasInList,
  updateHub,
  updateSources,
  reorderHomeSources,
  checkFollowing,
  onScroll,
}: {
  homeRef: RefObject<HTMLDivElement | null>;
  quickMenuRef: RefObject<HTMLDivElement | null>;
  sources: NovelSourceInfo[];
  homeSources: NovelSourceInfo[];
  sourceId: NovelSourceId;
  sourceBusy: boolean;
  lists: Record<NovelLibraryKey, OnlineNovel[]>;
  localItems: MediaItem[];
  follows: NovelFollowState[];
  followingBusy: boolean;
  latestDownloadedNovels: OnlineNovel[];
  downloadQueueGroups: DownloadQueueGroup[];
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
  resumeSearch(): boolean;
  local(): void;
  open(novel: OnlineNovel): void;
  openLocal(item: MediaItem): void;
  readDownloaded(novel: OnlineNovel): Promise<void>;
  openHubMenu(item: NovelCardItem, event: ReactMouseEvent): void;
  hasInList(list: NovelLibraryKey, novel: OnlineNovel): boolean;
  updateHub(list: NovelHubList, novel: OnlineNovel, value: boolean): Promise<void>;
  updateSources(ids: NovelSourceId[], enabled: boolean): Promise<void>;
  reorderHomeSources(
    draggedId: string,
    targetId: string,
    insertAfter: boolean,
  ): void;
  checkFollowing(): Promise<void>;
  onScroll(node: HTMLElement): void;
}) {
  const sourceMenuOpen = useOnlineNovelsStore((s) => s.sourceMenuOpen);
  const toggleSourceMenuOpen = useOnlineNovelsStore(
    (s) => s.toggleSourceMenuOpen,
  );
  const sourceSort = useOnlineNovelsStore((s) => s.sourceSort);
  const setSourceSort = useOnlineNovelsStore((s) => s.setSourceSort);
  const collapsedHome = useOnlineNovelsStore((s) => s.collapsedHome);
  const toggleCollapsedHome = useOnlineNovelsStore(
    (s) => s.toggleCollapsedHome,
  );
  const setDownloadQueueOpen = useOnlineNovelsStore(
    (s) => s.setDownloadQueueOpen,
  );

  const cards = (key: NovelLibraryKey) => {
    const items = key === "downloads" ? latestDownloadedNovels : lists[key] || [];
    return (
      <ReadingHubCards
        items={items.slice(0, 10)}
        identity={(novel) => `${novel.sourceId}:${novel.novelId}`}
        title={(novel) => novel.title}
        cover={(novel) => <Cover item={novelCardItem(novel)} />}
        open={key === "downloads" ? (novel) => void readDownloaded(novel) : open}
        contextMenu={(novel, event) => openHubMenu(novel, event)}
        empty="暂无小说"
        toggleLater={(novel, value) =>
          void act(() => updateHub("readLater", novel, value))
        }
        isLater={(novel) => hasInList("readLater", novel)}
      />
    );
  };

  const homeRow = (key: NovelLibraryKey | "local", title: string) => {
    const count =
      key === "local" ? localItems.length : lists[key]?.length || 0;
    return (
      <section
        key={key}
        className={`comic-home-row ${count ? "" : "is-empty"} ${collapsedHome[key] ? "is-collapsed" : ""}`}
      >
        <div className="comic-home-heading">
          <HomeSectionToggle
            title={title}
            count={count}
            collapsed={!!collapsedHome[key]}
            onClick={() => toggleCollapsedHome(key)}
          />
          <button
            className="text-button"
            onClick={() => (key === "local" ? local() : go({ section: key }))}
          >
            {key === "local"
              ? "浏览本地小说"
              : key === "downloads"
                ? "管理下载"
                : "查看全部"}
            <ArrowRight size={14} />
          </button>
          {key === "downloads" && (
            <button
              className="text-button download-queue-trigger"
              onClick={() => setDownloadQueueOpen(true)}
            >
              下载队列{" "}
              <span>
                {downloadQueueGroups.reduce(
                  (total, group) => total + group.taskIds.length,
                  0,
                )}
              </span>
            </button>
          )}
          {key === "following" && (
            <button
              className="text-button"
              disabled={followingBusy || !follows.length}
              onClick={() => void act(checkFollowing)}
            >
              <RefreshCw size={14} />
              检查更新
            </button>
          )}
        </div>
        {!collapsedHome[key] &&
          (key === "local" ? (
            <ReadingHubCards
              items={localItems.slice(0, 10)}
              identity={(item) => item.id}
              title={(item) => item.title}
              cover={(item) => <Cover item={item} />}
              open={openLocal}
              contextMenu={(item, event) => openHubMenu(item, event)}
              empty="暂无本地小说，进入本地库添加 TXT 或 EPUB"
            />
          ) : (
            cards(key)
          ))}
        {key === "following" &&
          !collapsedHome[key] &&
          follows.some((follow) => follow.error) && (
            <p className="muted">部分小说源暂时无法检查；上次检查结果仍保留。</p>
          )}
      </section>
    );
  };

  return (
    <div
      ref={homeRef}
      className="comic-home"
      onScroll={(event) => onScroll(event.currentTarget)}
    >
      <ReadingHomeSearch
        kind="小说"
        open={() =>
          resumeSearch() ||
          go(
            {
              section: "search",
              providerId: sourceId,
              searchMode: "aggregate",
            },
            "root",
          )
        }
      />
      <section className="comic-home-row comic-home-sources">
        <div className="comic-home-heading">
          <button
            className="text-button comic-source-management-entry"
            onClick={() => go({ section: "sources" })}
          >
            小说源<span>{sources.filter((s) => s.enabled).length}</span>
            <ArrowRight size={14} />
          </button>
          <span className="spacer" />
          <div className="comic-source-tools" ref={quickMenuRef}>
            <button
              className="icon-button comic-source-tools-trigger"
              aria-label="小说源排序与激活"
              aria-haspopup="dialog"
              aria-expanded={sourceMenuOpen}
              onClick={toggleSourceMenuOpen}
            >
              <ArrowDownUp size={16} />
            </button>
            {sourceMenuOpen && (
              <div
                className="comic-source-tools-menu"
                role="dialog"
                aria-label="小说源排序与激活"
              >
                <label className="comic-source-sort-control">
                  <span>排序方式</span>
                  <select
                    value={sourceSort}
                    onChange={(event) => setSourceSort(event.target.value)}
                  >
                    <option value="default">默认顺序</option>
                    <option value="name-asc">名称升序</option>
                    <option value="name-desc">名称降序</option>
                    <option value="custom">自定义</option>
                  </select>
                </label>
                <div className="comic-source-bulk-actions">
                  <button
                    disabled={sourceBusy || sources.every((s) => s.enabled)}
                    onClick={() =>
                      void act(() =>
                        updateSources(
                          sources.map((s) => s.id),
                          true,
                        ),
                      )
                    }
                  >
                    全部激活
                  </button>
                  <button
                    disabled={sourceBusy || sources.every((s) => !s.enabled)}
                    onClick={() =>
                      void act(() =>
                        updateSources(
                          sources.map((s) => s.id),
                          false,
                        ),
                      )
                    }
                  >
                    全部停用
                  </button>
                </div>
                <SourceOrderList
                  items={homeSources}
                  idPrefix="novel"
                  disabled={sourceBusy}
                  emptyText="还没有安装小说源。"
                  onToggle={(source, enabled) => {
                    void act(() => updateSources([source.id], enabled));
                  }}
                  onReorder={reorderHomeSources}
                />
              </div>
            )}
          </div>
        </div>
        <div className="comic-source-pills novel-source-pills">
          {homeSources
            .filter((source) => source.enabled)
            .map((source) => (
              <button
                key={source.id}
                onClick={() =>
                  go({ section: "discover", providerId: source.id })
                }
              >
                {source.name}
              </button>
            ))}
          {!sources.some((source) => source.enabled) && (
            <span className="muted">还没有启用的源，请进入管理页启用。</span>
          )}
        </div>
      </section>
      {homeRow("history", "最近阅读")}
      {homeRow("shelf", "书架")}
      {homeRow("readLater", "稍后阅读")}
      {homeRow("local", "本地小说")}
      {homeRow("following", "追更")}
      {homeRow("downloads", "已下载")}
    </div>
  );
}

export function NovelDownloadsToolbarControls({
  active,
  totalMatches,
  sourceTabs,
  queueTaskCount,
}: {
  active: boolean;
  totalMatches: number;
  sourceTabs: { id: string; count: number; name: string }[];
  queueTaskCount: number;
}) {
  const downloadSourceFilter = useOnlineNovelsStore(
    (s) => s.downloadSourceFilter,
  );
  const setDownloadSourceFilter = useOnlineNovelsStore(
    (s) => s.setDownloadSourceFilter,
  );
  const downloadSearchOpen = useOnlineNovelsStore((s) => s.downloadSearchOpen);
  const setDownloadSearchOpen = useOnlineNovelsStore(
    (s) => s.setDownloadSearchOpen,
  );
  const downloadSearch = useOnlineNovelsStore((s) => s.downloadSearch);
  const setDownloadSearch = useOnlineNovelsStore((s) => s.setDownloadSearch);
  const resetDownloadsFilter = useOnlineNovelsStore(
    (s) => s.resetDownloadsFilter,
  );
  const downloadSort = useOnlineNovelsStore((s) => s.downloadSort);
  const setDownloadSort = useOnlineNovelsStore((s) => s.setDownloadSort);
  const setDownloadQueueOpen = useOnlineNovelsStore(
    (s) => s.setDownloadQueueOpen,
  );
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!active) {
      resetDownloadsFilter();
      return;
    }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]"))
        return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        setDownloadSearchOpen(true);
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
      } else if (event.key === "Escape" && downloadSearchOpen) {
        event.preventDefault();
        event.stopPropagation();
        setDownloadSearch("");
        setDownloadSearchOpen(false);
      }
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [
    active,
    downloadSearchOpen,
    resetDownloadsFilter,
    setDownloadSearch,
    setDownloadSearchOpen,
  ]);

  if (!active) return null;

  return (
    <>
      <div
        className={downloadStyles.sourceTabs}
        role="tablist"
        aria-label="已下载来源分类"
      >
        <button
          type="button"
          role="tab"
          aria-selected={downloadSourceFilter === "all"}
          className={
            downloadSourceFilter === "all" ? downloadStyles.sourceTabActive : ""
          }
          onClick={() => setDownloadSourceFilter("all")}
        >
          全部 <span>{totalMatches}</span>
        </button>
        {sourceTabs.map((source) => (
          <button
            type="button"
            role="tab"
            key={source.id}
            aria-selected={downloadSourceFilter === source.id}
            className={
              downloadSourceFilter === source.id
                ? downloadStyles.sourceTabActive
                : ""
            }
            onClick={() => setDownloadSourceFilter(source.id)}
          >
            {source.name} <span>{source.count}</span>
          </button>
        ))}
      </div>
      <div className={downloadStyles.search}>
        {downloadSearchOpen && (
          <input
            ref={searchInputRef}
            type="search"
            aria-label="搜索已下载小说"
            placeholder="搜索标题、作者、简介等 · Ctrl+F"
            value={downloadSearch}
            onChange={(event) => setDownloadSearch(event.target.value)}
          />
        )}
        <button
          type="button"
          className={`text-button${downloadSearchOpen ? ` ${downloadStyles.searchActive}` : ""}`}
          aria-label={downloadSearchOpen ? "关闭已下载搜索" : "搜索已下载小说"}
          aria-expanded={downloadSearchOpen}
          title="搜索已下载小说（Ctrl+F）"
          onClick={() => {
            if (downloadSearchOpen) {
              setDownloadSearch("");
              setDownloadSearchOpen(false);
            } else {
              setDownloadSearchOpen(true);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }
          }}
        >
          <Search size={16} />
        </button>
      </div>
      <select
        className={downloadStyles.sort}
        aria-label="已下载小说排序方式"
        value={downloadSort}
        onChange={(event) => setDownloadSort(event.target.value)}
      >
        <option value="download-newest">下载时间（新到旧）</option>
        <option value="download-oldest">下载时间（旧到新）</option>
        <option value="title-asc">标题升序</option>
        <option value="title-desc">标题降序</option>
      </select>
      <button
        className="text-button download-queue-trigger"
        aria-haspopup="dialog"
        onClick={() => setDownloadQueueOpen(true)}
      >
        下载队列 <span>{queueTaskCount}</span>
      </button>
    </>
  );
}

export function NovelLibraryView({
  section,
  novels,
  followingList,
  follows,
  followingBusy,
  downloadSearchTerms,
  memory,
  remember,
  open,
  readDownloaded,
  openHubMenu,
  favorite,
  checkFollowing,
}: {
  section: NovelLibraryKey;
  novels: OnlineNovel[];
  followingList: OnlineNovel[];
  follows: NovelFollowState[];
  followingBusy: boolean;
  downloadSearchTerms: string[];
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  open(novel: OnlineNovel): void;
  readDownloaded(novel: OnlineNovel): Promise<void>;
  openHubMenu(item: NovelCardItem, event: ReactMouseEvent): void;
  favorite(novel: OnlineNovel): void;
  checkFollowing(): Promise<void>;
}) {
  return (
    <>
      {section === "following" && (
        <>
          <button
            className="button secondary"
            disabled={followingBusy}
            onClick={() => void act(checkFollowing)}
          >
            检查更新
          </button>
          {follows
            .filter((follow) => follow.error || follow.newChapterIds.length)
            .map((follow) => (
              <p
                className={follow.error ? "novel-error" : novelStyles.muted}
                key={`${follow.sourceId}:${follow.novelId}`}
              >
                {followingList.find((novel) => sameNovel(novel, follow))
                  ?.title || follow.novelId}
                ：{follow.error || `${follow.newChapterIds.length} 个新章节`}
              </p>
            ))}
        </>
      )}
      {novels.length ? (
        <NovelResults
          key={section}
          novels={novels}
          memory={memory}
          remember={remember}
          open={
            section === "downloads"
              ? (novel) => void readDownloaded(novel)
              : open
          }
          contextMenu={openHubMenu}
          favorite={favorite}
          removeHistory={
            section === "history"
              ? (novel) => void act(() => api().removeHistory(refOf(novel)))
              : undefined
          }
        />
      ) : (
        <p className={novelStyles.muted}>
          {section === "downloads"
            ? downloadSearchTerms.length
              ? "没有匹配的已下载小说"
              : "此来源暂无已下载小说"
            : "此栏目暂无小说"}
        </p>
      )}
    </>
  );
}

export function buildNovelHubMenuItems({
  item,
  tasks,
  queryClient,
  open,
  hasInList,
  updateHub,
}: {
  item: NovelCardItem;
  tasks: NovelDownloadTask[];
  queryClient: QueryClient;
  open(novel: OnlineNovel): void;
  hasInList(list: NovelLibraryKey, novel: OnlineNovel): boolean;
  updateHub(list: NovelHubList, novel: OnlineNovel, value: boolean): Promise<void>;
}): HubMenuItem[] {
  const copyTitle = async (title: string) => {
    try {
      await window.media.copyText(title);
      useApp.getState().notify("已复制标题");
    } catch (error) {
      report(error);
    }
  };
  if (!isOnlineNovel(item)) {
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
          void window.media
            .favorite(item.id, !item.favorite)
            .then(() => useApp.getState().notify("已更新收藏")),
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
              void queryClient.invalidateQueries({
                queryKey: queryKeys.libraries.queriesRoot(),
              });
              useApp.getState().notify("已删除");
            } catch (error) {
              report(error);
            }
          })(),
      },
    ];
  }
  const itemTasks = tasks.filter((task) => sameNovel(task, item));
  return [
    { label: "详情", Icon: Info, onSelect: () => open(item) },
    {
      label: "复制标题",
      Icon: Copy,
      onSelect: () => void copyTitle(item.title),
    },
    {
      label: hasInList("shelf", item) ? "移出书架" : "加入书架",
      Icon: Heart,
      onSelect: () =>
        void act(() => updateHub("shelf", item, !hasInList("shelf", item))),
    },
    {
      label: hasInList("readLater", item) ? "移出稍后阅读" : "稍后阅读",
      Icon: BookmarkPlus,
      onSelect: () =>
        void act(() =>
          updateHub("readLater", item, !hasInList("readLater", item)),
        ),
    },
    {
      label: hasInList("following", item) ? "取消追更" : "追更",
      Icon: Bell,
      onSelect: () =>
        void act(() =>
          updateHub("following", item, !hasInList("following", item)),
        ),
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
                  await api().hubSet("readLater", refOf(item), false);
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
                  if (!value.chapters.length) return;
                  await api().enqueue(
                    refOf(item),
                    value.chapters.map((chapter) => chapter.id),
                  );
                  useApp.getState().notify("已加入下载队列");
                } catch (error) {
                  report(error);
                }
              })(),
          },
        ]),
  ];
}
