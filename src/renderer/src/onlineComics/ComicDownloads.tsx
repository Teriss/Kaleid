import { useEffect, useRef } from "react";
import { Search } from "lucide-react";
import { DownloadQueueModal, type DownloadQueueGroup } from "../ReadingHub";
import { api } from "./shared";
import { useOnlineComicsStore } from "./store";
import styles from "./ComicDownloads.module.css";

export function ComicDownloadsToolbarControls({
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
  const downloadSourceFilter = useOnlineComicsStore(
    (s) => s.downloadSourceFilter,
  );
  const setDownloadSourceFilter = useOnlineComicsStore(
    (s) => s.setDownloadSourceFilter,
  );
  const downloadSearchOpen = useOnlineComicsStore((s) => s.downloadSearchOpen);
  const setDownloadSearchOpen = useOnlineComicsStore(
    (s) => s.setDownloadSearchOpen,
  );
  const downloadSearch = useOnlineComicsStore((s) => s.downloadSearch);
  const setDownloadSearch = useOnlineComicsStore((s) => s.setDownloadSearch);
  const resetDownloadsFilter = useOnlineComicsStore(
    (s) => s.resetDownloadsFilter,
  );
  const downloadSort = useOnlineComicsStore((s) => s.downloadSort);
  const setDownloadSort = useOnlineComicsStore((s) => s.setDownloadSort);
  const setDownloadQueueOpen = useOnlineComicsStore(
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
        className={styles.sourceTabs}
        role="tablist"
        aria-label="已下载来源分类"
      >
        <button
          type="button"
          role="tab"
          aria-selected={downloadSourceFilter === "all"}
          className={
            downloadSourceFilter === "all" ? styles.sourceTabActive : ""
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
              downloadSourceFilter === source.id ? styles.sourceTabActive : ""
            }
            onClick={() => setDownloadSourceFilter(source.id)}
          >
            {source.name} <span>{source.count}</span>
          </button>
        ))}
      </div>
      <div className={styles.search}>
        {downloadSearchOpen && (
          <input
            ref={searchInputRef}
            type="search"
            aria-label="搜索已下载漫画"
            placeholder="搜索标题、标签等 · Ctrl+F"
            value={downloadSearch}
            onChange={(event) => setDownloadSearch(event.target.value)}
          />
        )}
        <button
          type="button"
          className={`text-button${downloadSearchOpen ? ` ${styles.searchActive}` : ""}`}
          aria-label={downloadSearchOpen ? "关闭已下载搜索" : "搜索已下载漫画"}
          aria-expanded={downloadSearchOpen}
          title="搜索已下载漫画（Ctrl+F）"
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
        className={styles.sort}
        aria-label="已下载漫画排序方式"
        value={downloadSort}
        onChange={(event) => setDownloadSort(event.target.value)}
      >
        <option value="download-newest">下载时间（新到旧）</option>
        <option value="download-oldest">下载时间（旧到新）</option>
        <option value="title-asc">标题升序</option>
        <option value="title-desc">标题降序</option>
        <option value="pages-desc">页数（多到少）</option>
        <option value="pages-asc">页数（少到多）</option>
        <option value="rating-desc">评分（高到低）</option>
        <option value="rating-asc">评分（低到高）</option>
      </select>
      <button
        className="text-button download-queue-trigger"
        aria-haspopup="dialog"
        onClick={() => setDownloadQueueOpen(true)}
      >
        下载中 <span>{queueTaskCount}</span>
      </button>
    </>
  );
}

export function ComicDownloadQueueModal({
  groups,
  close,
  run,
}: {
  groups: DownloadQueueGroup[];
  close(): void;
  run(operation: () => Promise<unknown>, reload?: boolean): Promise<void>;
}) {
  return (
    <DownloadQueueModal
      groups={groups}
      close={close}
      pause={(taskIds) =>
        void run(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "pause"))),
        )
      }
      resume={(taskIds) =>
        void run(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "resume"))),
        )
      }
      retry={(taskIds) =>
        void run(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "resume"))),
        )
      }
      retryAll={() => {
        const failedIds = groups.flatMap((group) => group.failedTaskIds || []);
        if (!failedIds.length) return;
        void run(() =>
          Promise.all(
            failedIds.map((id) => api().downloadAction(id, "resume")),
          ),
        );
      }}
      cancel={(taskIds) =>
        void run(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "cancel"))),
        )
      }
    />
  );
}
