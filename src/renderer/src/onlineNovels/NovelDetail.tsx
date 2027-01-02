import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Check, Clock3, Download } from "lucide-react";
import type { Progress } from "../../../shared/types";
import type {
  NovelDownloadTask,
  NovelHubList,
  NovelReaderState,
  NovelSourceId,
  OnlineNovel,
  OnlineNovelDetails,
  OnlineNovelRef,
} from "../../../shared/onlineNovels";
import {
  canEnqueueNovelChapter,
  novelDownloadLabel,
} from "../../../shared/novelDownloads";
import { IconButton } from "../components";
import { ReadingDetailHero, ReadingDetailSkeleton } from "../ReadingHub";
import { act, useApp } from "../store";
import { api, type NovelLibraryKey } from "./shared";
import { useOnlineNovelsStore } from "./store";
import styles from "./OnlineNovels.module.css";

const NovelViewer = lazy(() => import("../NovelViewer"));

export default function NovelDetail({
  novelRef,
  chapterId,
  sourceId,
  sourceName,
  details,
  detailError,
  reading,
  readerBusy,
  readerError,
  tasks,
  hasInList,
  updateHub,
  read,
  back,
}: {
  novelRef: OnlineNovelRef | undefined;
  chapterId: string | undefined;
  sourceId: NovelSourceId;
  sourceName: string;
  details: OnlineNovelDetails | undefined;
  detailError: string;
  reading: NovelReaderState | undefined;
  readerBusy: boolean;
  readerError: string;
  tasks: NovelDownloadTask[];
  hasInList(list: NovelLibraryKey, novel: OnlineNovel): boolean;
  updateHub(list: NovelHubList, novel: OnlineNovel, value: boolean): Promise<void>;
  read(id: string, progress?: Progress, entry?: "start" | "end"): Promise<void>;
  back(): void;
}) {
  const bumpRefresh = useOnlineNovelsStore((s) => s.bumpRefresh);
  const [selected, setSelected] = useState<string[]>([]);

  useEffect(() => {
    setSelected([]);
  }, [novelRef?.sourceId, novelRef?.novelId]);

  const downloadTasks = useMemo(() => {
    const map = new Map<string, NovelDownloadTask>();
    for (const task of tasks) {
      map.set(
        `${task.sourceId}\u0000${task.novelId}\u0000${task.chapterId ?? ""}`,
        task,
      );
    }
    return map;
  }, [tasks]);

  const taskOf = (novel: OnlineNovelRef, chapId: string) =>
    downloadTasks.get(
      `${novel.sourceId}\u0000${novel.novelId}\u0000${chapId ?? ""}`,
    );

  const isDownloaded = (novel: OnlineNovelRef, chapId: string) =>
    taskOf(novel, chapId)?.state === "completed";

  const canDownload = (novel: OnlineNovelRef, chapId: string) =>
    canEnqueueNovelChapter(taskOf(novel, chapId));

  const groupDownloadLabel = (
    novel: OnlineNovelRef,
    chapters: OnlineNovelDetails["chapters"],
    initialLabel: string,
  ) => {
    if (chapters.every((chapter) => isDownloaded(novel, chapter.id)))
      return "已下载";
    const entries = chapters.map((chapter) => taskOf(novel, chapter.id));
    if (entries.some(canEnqueueNovelChapter))
      return entries.some(Boolean) ? "补全下载" : initialLabel;
    return entries.some((task) => task?.state === "downloading")
      ? "下载中"
      : entries.some((task) => task?.retryAt && task.error)
        ? "等待重试"
        : entries.some((task) => task?.state === "queued")
          ? "排队中"
          : "已暂停";
  };

  async function exportEpub() {
    if (!novelRef) return;
    const quote = await api().exportQuote(novelRef);
    if (
      !window.confirm(
        `${quote.title}\n源站原生 EPUB 下载${quote.cost ? `将消耗 ${quote.cost} 金币` : "免费"}。\n确认后将选择保存位置。是否继续？`,
      )
    )
      return;
    const file = await api().exportEpub(quote.id);
    if (file) useApp.getState().notify("原生 EPUB 已保存");
  }

  return (
    <>
      {novelRef && !chapterId && !details && !detailError && (
        <ReadingDetailSkeleton kind="小说" sourceName={sourceName} />
      )}
      {!chapterId && detailError && (
        <div className="online-detail-error novel-error" role="alert">
          <h2>暂时无法加载小说详情</h2>
          <p>{detailError}</p>
          <button onClick={bumpRefresh}>重新加载</button>
          <button onClick={() => void act(() => api().webLogin(sourceId))}>
            打开源站登录与验证
          </button>
        </div>
      )}
      {details && !chapterId && (
        <article className="online-detail comic-detail-loaded novel-detail">
          <ReadingDetailHero
            source={sourceName}
            title={details.title}
            cover={details.cover}
            subtitle={details.author}
            metadata={
              details.updatedAt && (
                <p className="comic-detail-updated">
                  更新于 {details.updatedAt}
                </p>
              )
            }
            actions={
              <>
                <button
                  className="button primary"
                  disabled={!details.chapters.length}
                  onClick={() =>
                    void read(details.lastChapterId || details.chapters[0].id)
                  }
                >
                  {details.lastChapterId ? "继续阅读" : "开始阅读"}
                </button>
                {(
                  [
                    ["shelf", "书架"],
                    ["readLater", "稍后阅读"],
                    ["following", "追更"],
                  ] as const
                ).map(([key, title]) => (
                  <button
                    key={key}
                    className="button secondary"
                    aria-pressed={hasInList(key, details)}
                    onClick={() =>
                      void act(() =>
                        updateHub(key, details, !hasInList(key, details)),
                      )
                    }
                  >
                    {hasInList(key, details) ? `移出${title}` : `加入${title}`}
                  </button>
                ))}
                {details.canExport && (
                  <button
                    className="button secondary"
                    onClick={() => void act(exportEpub)}
                  >
                    源站原生 EPUB
                    {details.exportCost ? ` · ${details.exportCost} 金币` : ""}
                  </button>
                )}
              </>
            }
          />
          {details.description?.trim() && (
            <section className="comic-detail-section">
              <h2>简介</h2>
              <p className="online-description">{details.description}</p>
            </section>
          )}
          {details.refreshError && (
            <p className="novel-error" role="alert">
              当前显示已保存目录：{details.refreshError}
            </p>
          )}
          <section className="comic-detail-section comic-detail-chapter-section">
            <div className="comic-detail-section-heading">
              <h2>目录 · {details.chapters.length} 章</h2>
              <div className="comic-detail-chapter-tools">
                <button
                  className="text-button"
                  onClick={() => setSelected(details.chapters.map((c) => c.id))}
                >
                  全选
                </button>
                <button className="text-button" onClick={() => setSelected([])}>
                  取消选择
                </button>
              </div>
            </div>
            <div className="online-row online-download-actions">
              <button
                className="button secondary"
                disabled={!selected.length}
                onClick={() => void act(() => api().enqueue(details, selected))}
              >
                <Download size={15} />
                下载所选 {selected.length || ""}
              </button>
              <button
                className="button secondary"
                disabled={
                  !details.chapters.length ||
                  !details.chapters.some((c) => canDownload(details, c.id))
                }
                onClick={() =>
                  void act(() =>
                    api().enqueue(
                      details,
                      details.chapters.map((c) => c.id),
                    ),
                  )
                }
              >
                {details.chapters.length &&
                details.chapters.every((c) => isDownloaded(details, c.id)) ? (
                  <Check size={15} />
                ) : (
                  <Download size={15} />
                )}
                {details.chapters.length
                  ? groupDownloadLabel(details, details.chapters, "下载全书")
                  : "下载全书"}
              </button>
              <button
                className="button secondary"
                disabled={
                  !details.chapters.some(
                    (c) => !c.progress?.completed && canDownload(details, c.id),
                  )
                }
                onClick={() =>
                  void act(() =>
                    api().enqueue(
                      details,
                      details.chapters
                        .filter(
                          (c) =>
                            !c.progress?.completed &&
                            canDownload(details, c.id),
                        )
                        .map((c) => c.id),
                    ),
                  )
                }
              >
                下载未读
              </button>
            </div>
            <div className={styles.volumes}>
              {details.chapters
                .reduce<{ title: string; chapters: typeof details.chapters }[]>(
                  (volumes, chapter) => {
                    if (
                      !volumes.length ||
                      volumes.at(-1)!.title !== chapter.volume
                    )
                      volumes.push({ title: chapter.volume, chapters: [] });
                    volumes.at(-1)!.chapters.push(chapter);
                    return volumes;
                  },
                  [],
                )
                .map((volume, index) => (
                  <section
                    className="novel-volume"
                    key={`${index}:${volume.title}`}
                  >
                    <div className="comic-detail-section-heading">
                      <h3>{volume.title || "正文"}</h3>
                      <button
                        className="text-button"
                        disabled={
                          !volume.chapters.some((chapter) =>
                            canDownload(details, chapter.id),
                          )
                        }
                        onClick={() =>
                          void act(() =>
                            api().enqueue(
                              details,
                              volume.chapters.map((chapter) => chapter.id),
                            ),
                          )
                        }
                      >
                        {volume.chapters.every((chapter) =>
                          isDownloaded(details, chapter.id),
                        ) ? (
                          <Check size={14} />
                        ) : (
                          <Download size={14} />
                        )}
                        {groupDownloadLabel(
                          details,
                          volume.chapters,
                          "下载整卷",
                        )}
                      </button>
                    </div>
                    <div className="online-chapters">
                      {volume.chapters.map((chapter) => (
                        <div
                          key={chapter.id}
                          data-hub-id={`chapter:${chapter.id}`}
                        >
                          <input
                            type="checkbox"
                            aria-label={`选择章节 ${chapter.title}`}
                            checked={selected.includes(chapter.id)}
                            onChange={(event) =>
                              setSelected((old) =>
                                event.target.checked
                                  ? [...old, chapter.id]
                                  : old.filter((id) => id !== chapter.id),
                              )
                            }
                          />
                          <button
                            onClick={() => void act(() => read(chapter.id))}
                          >
                            <span>{chapter.title}</span>
                            <small title={taskOf(details, chapter.id)?.error}>
                              {novelDownloadLabel(
                                taskOf(details, chapter.id),
                              ) ||
                                (chapter.progress?.completed
                                  ? "已读"
                                  : chapter.progress
                                    ? "阅读中"
                                    : "未读")}
                            </small>
                          </button>
                          <IconButton
                            label={
                              canDownload(details, chapter.id)
                                ? `${taskOf(details, chapter.id) ? "重试下载" : "下载"} ${chapter.title}`
                                : `${chapter.title} ${novelDownloadLabel(taskOf(details, chapter.id))}`
                            }
                            disabled={!canDownload(details, chapter.id)}
                            onClick={() =>
                              void act(() =>
                                api().enqueue(details, [chapter.id]),
                              )
                            }
                          >
                            {isDownloaded(details, chapter.id) ? (
                              <Check size={14} />
                            ) : !canDownload(details, chapter.id) ? (
                              <Clock3 size={14} />
                            ) : (
                              <Download size={14} />
                            )}
                          </IconButton>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
            </div>
          </section>
        </article>
      )}
      {chapterId && (
        <div className="novel-reader-surface viewer viewer-novel">
          {reading ? (
            <Suspense
              fallback={
                <div className={styles.readerPending}>
                  <p role="status">正在加载阅读器…</p>
                </div>
              }
            >
              <NovelViewer
                key={reading.item.id}
                item={reading.item}
                close={back}
                online={{
                  details: reading.details,
                  bookmarks: reading.bookmarks,
                  chapterId: reading.item.onlineNovelRef!.chapterId,
                  navigateChapter: read,
                }}
              />
            </Suspense>
          ) : (
            <div className={styles.readerPending}>
              <button className="button secondary" onClick={back}>
                返回目录
              </button>
              {readerBusy ? (
                <p role="status">正在加载章节与插图…</p>
              ) : (
                <>
                  <p role="alert">{readerError || detailError || "章节无法读取"}</p>
                  <button className="button secondary" onClick={bumpRefresh}>
                    重试章节
                  </button>
                  <button
                    className="button secondary"
                    onClick={() => void act(() => api().webLogin(sourceId))}
                  >
                    网页登录与验证
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
