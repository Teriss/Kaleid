import { lazy, Suspense, useEffect, useState, type MutableRefObject } from "react";
import {
  ArrowLeft,
  BookmarkPlus,
  BookOpen,
  Check,
  Download,
  Heart,
  RefreshCw,
} from "lucide-react";
import type { BrowseLocation, NavigationMode } from "../../../shared/navigation";
import type { MediaItem } from "../../../shared/types";
import type {
  ComicDownloadTask,
  ComicFollowState,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../../shared/onlineComics";
import { formatOnlineComicError as formatComicError } from "../../../shared/onlineComicErrors";
import { IconButton } from "../components";
import ComicPreviews from "../ComicPreviews";
import type { ComicPreviewSession } from "../comicPreviewSession";
import {
  ReadingDetailHero,
  ReadingDetailSkeleton as ComicDetailSkeleton,
} from "../ReadingHub";
import {
  api,
  comicId,
  hub,
  mapEntries,
  refOf,
  type ComicDetailPreview,
  type HubCardItem,
} from "./shared";

export function ComicDetailToolbar({
  sourceName,
  detailStatus,
  busy,
  onBack,
  onRefresh,
}: {
  sourceName: string;
  detailStatus: "loading" | "ready" | "error";
  busy: boolean;
  onBack(): void;
  onRefresh(): void;
}) {
  return (
    <header className="comic-detail-toolbar">
      <button className="button secondary comic-detail-back" onClick={onBack}>
        <ArrowLeft size={17} /> 返回
      </button>
      <span>{sourceName}</span>
      <span className="spacer" />
      {detailStatus === "ready" && (
        <IconButton label="刷新漫画详情" disabled={busy} onClick={onRefresh}>
          <RefreshCw size={16} />
        </IconButton>
      )}
    </header>
  );
}

export default function ComicDetail({
  scope,
  detailKey,
  detailIdentity,
  sourceName,
  details,
  detailStatus,
  detailError,
  busy,
  detailPreview,
  skeletonExitIdentity,
  follows,
  laterIds,
  taskOf,
  previewSession,
  rememberDetailCover,
  onSaveDetailScroll,
  retryDetail,
  openComicTag,
  setLater,
  onFollowUpdated,
  run,
  go,
}: {
  scope: BrowseLocation;
  detailKey: string;
  detailIdentity: string;
  sourceName: string;
  details?: OnlineComicDetails;
  detailStatus: "loading" | "ready" | "error";
  detailError: string;
  busy: boolean;
  detailPreview: MutableRefObject<ComicDetailPreview | null>;
  skeletonExitIdentity: string | null;
  follows: ComicFollowState[];
  laterIds: Set<string>;
  taskOf(
    comic: OnlineComicRef,
    chapterId: string | null,
  ): ComicDownloadTask | undefined;
  previewSession(value: OnlineComicDetails): ComicPreviewSession;
  rememberDetailCover(image: HTMLImageElement): void;
  onSaveDetailScroll(): void;
  retryDetail(): Promise<void>;
  openComicTag(
    details: OnlineComicDetails,
    namespace: string,
    value: string,
  ): Promise<void>;
  setLater(item: HubCardItem, value: boolean): Promise<void>;
  onFollowUpdated(next: ComicFollowState[]): void;
  run(operation: () => Promise<unknown>, reload?: boolean): Promise<void>;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
}) {
  const [selected, setSelected] = useState<(string | null)[]>([]);
  const [chapterOrderReversed, setChapterOrderReversed] = useState(false);

  useEffect(() => {
    setSelected([]);
    setChapterOrderReversed(false);
  }, [scope.providerId, scope.remoteId]);

  if (!details) {
    return detailStatus === "loading" ? (
      <ComicDetailSkeleton
        sourceName={
          detailPreview.current?.identity === detailIdentity
            ? detailPreview.current.sourceName
            : sourceName
        }
        title={
          detailPreview.current?.identity === detailIdentity
            ? detailPreview.current.title
            : undefined
        }
        cover={
          detailPreview.current?.identity === detailIdentity
            ? detailPreview.current.cover
            : undefined
        }
      />
    ) : (
      <div className="online-detail-error" role="alert">
        <h2>暂时无法加载漫画详情</h2>
        <p>{detailError || "请检查网络后重试。"}</p>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => void retryDetail()}
        >
          {busy ? "重试中…" : "重试"}
        </button>
      </div>
    );
  }

  return (
    <div className="comic-detail-transition-scene">
      <main className="online-detail comic-detail-loaded">
        <ReadingDetailHero
          source={sourceName}
          title={details.title}
          cover={details.cover}
          subtitle={details.subtitle}
          onCoverLoad={(event) => rememberDetailCover(event.currentTarget)}
          metadata={
            <>
              {typeof details.stars === "number" &&
                Number.isFinite(details.stars) && (
                  <p
                    className="comic-detail-rating"
                    aria-label={`评分 ${details.stars} / 5`}
                  >
                    <span>
                      {"★".repeat(
                        Math.max(0, Math.min(5, Math.round(details.stars))),
                      )}
                      {"☆".repeat(
                        5 - Math.max(0, Math.min(5, Math.round(details.stars))),
                      )}
                    </span>{" "}
                    {details.stars.toFixed(2)}
                  </p>
                )}
              {details.updateTime && (
                <p className="comic-detail-updated">
                  更新于 {details.updateTime}
                </p>
              )}
              {details.offline && (
                <p className="comic-detail-offline muted">
                  {details.refreshError
                    ? `刷新失败：${formatComicError(details.refreshError)}，当前显示已保存的信息。`
                    : "当前显示已保存的信息。"}
                </p>
              )}
            </>
          }
          actions={
            <>
              <button
                className="button primary"
                onClick={() => {
                  const c =
                    details.chapters.find(
                      (chapter) => chapter.id === details.lastChapterId,
                    ) || details.chapters[0];
                  if (c)
                    go(
                      {
                        remoteId: details.comicId,
                        providerId: details.sourceId,
                        remoteKind: "chapter",
                        comicChapterId: c.id,
                      },
                      "push",
                    );
                }}
                disabled={!details.chapters.length}
              >
                <BookOpen size={16} />
                {details.lastChapterId ||
                details.chapters.some(
                  (chapter) => chapter.progress?.page != null,
                )
                  ? "继续阅读"
                  : "开始阅读"}
              </button>
              {!details.hasChapters && (
                <button
                  className="button secondary"
                  disabled={!!taskOf(details, null)}
                  onClick={() =>
                    void run(() => api().enqueue(refOf(details), [null]))
                  }
                >
                  {taskOf(details, null) ? (
                    <Check size={16} />
                  ) : (
                    <Download size={16} />
                  )}
                  {taskOf(details, null) ? "已下载" : "下载全本"}
                </button>
              )}
              <button
                className="button secondary"
                onClick={() =>
                  void run(
                    () => api().favorite(refOf(details), !details.favorite),
                    true,
                  )
                }
              >
                <Heart size={16} />
                {details.favorite ? "移出本地收藏" : "加入本地收藏"}
              </button>
              <button
                className="button secondary"
                onClick={() =>
                  void setLater(details, !laterIds.has(comicId(details)))
                }
              >
                <BookmarkPlus size={16} />
                {laterIds.has(comicId(details)) ? "已加入稍后阅读" : "稍后阅读"}
              </button>
              <button
                className="button secondary"
                onClick={() =>
                  void run(async () => {
                    await hub().set(
                      "following",
                      {
                        kind: "online",
                        sourceId: details.sourceId,
                        comicId: details.comicId,
                      },
                      !follows.some(
                        (state) =>
                          state.ref.sourceId === details.sourceId &&
                          state.ref.comicId === details.comicId,
                      ),
                    );
                    onFollowUpdated(await hub().following());
                  })
                }
              >
                {follows.some(
                  (state) =>
                    state.ref.sourceId === details.sourceId &&
                    state.ref.comicId === details.comicId,
                )
                  ? "取消追更"
                  : "追更"}
              </button>
            </>
          }
        />
        {details.description?.trim() && (
          <section className="comic-detail-section comic-detail-description-section">
            <h2>简介</h2>
            <p className="online-description">{details.description}</p>
          </section>
        )}
        {(() => {
          const entries: [string, unknown][] = Array.isArray(details.tags)
            ? [["标签", details.tags]]
            : mapEntries(details.tags);
          const groups =
            details.tagDisplay ||
            entries.map(([namespace, rawValues]) => ({
              namespace,
              label: namespace,
              tags: (Array.isArray(rawValues)
                ? rawValues
                : rawValues == null || rawValues === ""
                  ? []
                  : [rawValues]
              ).map((value) => ({
                value: String(value),
                label: String(value),
              })),
            }));
          const metadata = [
            ...(details.uploader &&
            !groups.some(
              (group) => group.namespace.toLowerCase() === "uploader",
            )
              ? [
                  {
                    namespace: "uploader",
                    label: "上传者",
                    tags: [
                      {
                        value: details.uploader,
                        label: details.uploader,
                      },
                    ],
                  },
                ]
              : []),
            ...(details.uploadTime
              ? [
                  {
                    namespace: "uploadTime",
                    label: "上传时间",
                    tags: [
                      {
                        value: details.uploadTime,
                        label: details.uploadTime,
                      },
                    ],
                  },
                ]
              : []),
            ...(typeof details.maxPage === "number" &&
            Number.isFinite(details.maxPage)
              ? [
                  {
                    namespace: "maxPage",
                    label: "页数",
                    tags: [
                      {
                        value: String(details.maxPage),
                        label: String(details.maxPage),
                      },
                    ],
                  },
                ]
              : []),
          ];
          const completeGroups = [...groups, ...metadata];
          const visibleGroups = completeGroups.filter(
            (group) => group.tags.length > 0,
          );
          if (!visibleGroups.length) return null;
          return (
            <section className="comic-detail-section comic-detail-information">
              <h2>信息</h2>
              {visibleGroups.map((group, index) => (
                <div className="comic-detail-tag-group" key={group.namespace}>
                  <strong
                    className={`comic-detail-tag-namespace tag-color-${index % 8}`}
                  >
                    {group.label}
                  </strong>
                  <div>
                    {group.tags.map((tag, tagIndex) => (
                      <button
                        className="comic-detail-tag"
                        key={`${tag.value}-${tagIndex}`}
                        title={
                          tag.label !== tag.value ? tag.value : undefined
                        }
                        onClick={() =>
                          void openComicTag(details, group.namespace, tag.value)
                        }
                      >
                        {tag.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {details.tagDisplay && (
                <small className="comic-detail-tag-credit">
                  标签翻译数据来自 EhTagTranslation，遵循 CC BY-NC-SA 3.0
                </small>
              )}
            </section>
          );
        })()}
        {details.hasChapters && (
          <section className="comic-detail-section comic-detail-chapter-section">
            <div className="comic-detail-section-heading">
              <div>
                <h2>章节</h2>
                <span>{details.chapters.length} 话</span>
              </div>
              <div className="comic-detail-chapter-tools">
                <button
                  className="text-button"
                  onClick={() => setChapterOrderReversed((value) => !value)}
                >
                  {chapterOrderReversed ? "正序" : "倒序"}
                </button>
                <button
                  className="text-button"
                  disabled={
                    !details.chapters.length ||
                    details.chapters.every((chapter) =>
                      taskOf(details, chapter.id),
                    )
                  }
                  onClick={() =>
                    void run(() =>
                      api().enqueue(
                        refOf(details),
                        details.chapters.map((chapter) => chapter.id),
                      ),
                    )
                  }
                >
                  {details.chapters.length &&
                  details.chapters.every((chapter) =>
                    taskOf(details, chapter.id),
                  ) ? (
                    <Check size={14} />
                  ) : (
                    <Download size={14} />
                  )}
                  {details.chapters.length &&
                  details.chapters.every((chapter) =>
                    taskOf(details, chapter.id),
                  )
                    ? "已下载"
                    : "下载全部"}
                </button>
                <button
                  className="text-button"
                  disabled={!details.chapters.length}
                  onClick={() =>
                    setSelected(
                      selected.length === details.chapters.length &&
                        details.chapters.length > 0
                        ? []
                        : details.chapters.map((chapter) => chapter.id),
                    )
                  }
                >
                  {selected.length === details.chapters.length &&
                  details.chapters.length > 0
                    ? "取消全选"
                    : "全选"}
                </button>
                <button
                  className="text-button"
                  disabled={
                    !details.chapters.some(
                      (chapter) =>
                        !chapter.progress?.completed &&
                        !taskOf(details, chapter.id),
                    )
                  }
                  onClick={() =>
                    void run(() =>
                      api().enqueue(
                        refOf(details),
                        details.chapters
                          .filter(
                            (chapter) =>
                              !chapter.progress?.completed &&
                              !taskOf(details, chapter.id),
                          )
                          .map((chapter) => chapter.id),
                      ),
                    )
                  }
                >
                  <Download size={14} />
                  下载未读
                </button>
              </div>
            </div>
            {!!selected.length && (
              <div className="online-row online-download-actions">
                <button
                  className="button"
                  onClick={() =>
                    void run(() => api().enqueue(refOf(details), selected))
                  }
                >
                  <Download size={15} />
                  下载所选 {selected.length}
                </button>
              </div>
            )}
            {details.chapters.length ? (
              <div className="online-chapters">
                {(chapterOrderReversed
                  ? [...details.chapters].reverse()
                  : details.chapters
                ).map((chapter, index) => (
                  <div key={chapter.id ?? "body"}>
                    <input
                      type="checkbox"
                      aria-label={`选择 ${chapter.title}`}
                      checked={selected.includes(chapter.id)}
                      onChange={(e) =>
                        setSelected((old) =>
                          e.target.checked
                            ? [...old, chapter.id]
                            : old.filter((c) => c !== chapter.id),
                        )
                      }
                    />
                    <button
                      onClick={() =>
                        go(
                          {
                            providerId: details.sourceId,
                            remoteId: details.comicId,
                            remoteKind: "chapter",
                            comicChapterId: chapter.id,
                          },
                          "push",
                        )
                      }
                    >
                      <span>
                        {chapter.group ? `${chapter.group} · ` : ""}
                        {chapter.title}
                      </span>
                      <small>
                        {taskOf(details, chapter.id)
                          ? "已下载"
                          : chapter.progress?.completed
                            ? "已读"
                            : chapter.progress?.page != null
                              ? `阅读中 · 第 ${chapter.progress.page} 页`
                              : `第 ${details.chapters.length - (chapterOrderReversed ? index + 1 : index)} 话`}
                      </small>
                    </button>
                    <IconButton
                      label={
                        taskOf(details, chapter.id)
                          ? `${chapter.title} 已下载`
                          : `下载 ${chapter.title}`
                      }
                      disabled={!!taskOf(details, chapter.id)}
                      onClick={() =>
                        void run(() =>
                          api().enqueue(refOf(details), [chapter.id]),
                        )
                      }
                    >
                      {taskOf(details, chapter.id) ? (
                        <Check size={14} />
                      ) : (
                        <Download size={14} />
                      )}
                    </IconButton>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">暂无章节。</p>
            )}
          </section>
        )}
        {(details.thumbnails !== undefined || details.hasThumbnailLoader) && (
          <ComicPreviews
            key={detailKey}
            session={previewSession(details)}
            canRead={!!details.chapters.length}
            read={(index) => {
              const chapter = details.chapters[0];
              if (!chapter) return;
              onSaveDetailScroll();
              go(
                {
                  providerId: details.sourceId,
                  remoteId: details.comicId,
                  remoteKind: "chapter",
                  comicChapterId: chapter.id,
                  comicInitialPage: index,
                },
                "push",
              );
            }}
          />
        )}
      </main>
      {skeletonExitIdentity === detailKey && (
        <ComicDetailSkeleton
          sourceName={sourceName}
          title={details.title}
          cover={
            detailPreview.current?.identity === detailIdentity
              ? detailPreview.current.cover || details.cover
              : details.cover
          }
          exiting
        />
      )}
    </div>
  );
}

export function ComicReaderSurface({
  scope,
  reader,
  onBack,
  go,
}: {
  scope: BrowseLocation;
  reader: MediaItem;
  onBack(): boolean;
  go(patch: Partial<BrowseLocation>, mode?: NavigationMode): void;
}) {
  return (
    <Suspense fallback={null}>
      <LazyComicViewer
        key={`${reader.id}:${scope.comicInitialPage ?? "resume"}`}
        item={reader}
        initialPage={scope.comicInitialPage}
        close={() => {
          if (!onBack())
            go(
              {
                providerId: scope.providerId,
                remoteId: scope.remoteId,
                remoteKind: "comic",
              },
              "replace",
            );
        }}
        switchItem={(item) => {
          const ref = item.remoteData!.comicRef;
          go(
            {
              providerId: ref.sourceId,
              remoteId: ref.comicId,
              remoteKind: "chapter",
              comicChapterId: ref.chapterId,
            },
            "replace",
          );
        }}
      />
    </Suspense>
  );
}

const LazyComicViewer = lazy(() => import("../ComicViewer"));
