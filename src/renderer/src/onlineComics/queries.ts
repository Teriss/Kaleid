import { useCallback, useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MediaItem } from "../../../shared/types";
import type {
  ComicDownloadTask,
  ComicFollowState,
  ComicHubRef,
  ComicSourceInfo,
  OnlineComic,
  OnlineComicDetails,
} from "../../../shared/onlineComics";
import { formatOnlineComicError as formatComicError } from "../../../shared/onlineComicErrors";
import type { DownloadQueueGroup } from "../ReadingHub";
import { queryKeys } from "../query";
import { useDownloadsStore } from "../stores";
import {
  api,
  hub,
  normalizedComicSearchText,
  type HubCardItem,
} from "./shared";

const LOCAL_RECENT_PARAMS = {
  type: "comic" as const,
  recent: true,
  sort: "recent" as const,
  limit: 200,
};

const LOCAL_FAVORITES_PARAMS = {
  type: "comic" as const,
  favorite: true,
  sort: "recent" as const,
  limit: 24,
};

const LOCAL_LIBRARY_PARAMS = {
  type: "comic" as const,
  sort: "added" as const,
  limit: 10,
};

export function useComicSourcesQuery() {
  return useQuery<ComicSourceInfo[]>({
    queryKey: queryKeys.onlineComics.sources(),
    queryFn: () => api().sources(),
    staleTime: 0,
  });
}

export function useComicDownloadsQuery() {
  const query = useQuery<ComicDownloadTask[]>({
    queryKey: queryKeys.onlineComics.downloads(),
    queryFn: () => api().downloads(),
    staleTime: 0,
  });
  useEffect(() => {
    if (query.data) {
      useDownloadsStore.getState().setComicDownloads(query.data);
    }
  }, [query.data]);
  return query;
}

export function useComicReadLaterRefsQuery() {
  return useQuery<ComicHubRef[]>({
    queryKey: queryKeys.onlineComics.hubList("readLater"),
    queryFn: () => hub().list("readLater"),
    staleTime: 0,
  });
}

export function useComicFollowingQuery() {
  return useQuery<ComicFollowState[]>({
    queryKey: queryKeys.onlineComics.following(),
    queryFn: () => hub().following(),
    staleTime: 0,
  });
}

export function useComicLibraryQuery(
  section: "shelf" | "history" | "downloads",
) {
  return useQuery<OnlineComic[]>({
    queryKey: queryKeys.onlineComics.library(section),
    queryFn: () => api().library(section),
    staleTime: 0,
  });
}

export function useLocalComicRecentQuery() {
  return useQuery<MediaItem[]>({
    queryKey: queryKeys.libraries.query(LOCAL_RECENT_PARAMS),
    queryFn: async () => (await window.media.query(LOCAL_RECENT_PARAMS)).items,
    staleTime: 0,
  });
}

export function useLocalComicFavoritesQuery() {
  return useQuery<MediaItem[]>({
    queryKey: queryKeys.libraries.query(LOCAL_FAVORITES_PARAMS),
    queryFn: async () =>
      (await window.media.query(LOCAL_FAVORITES_PARAMS)).items,
    staleTime: 0,
  });
}

export function useLocalComicLibraryQuery() {
  return useQuery<MediaItem[]>({
    queryKey: queryKeys.libraries.query(LOCAL_LIBRARY_PARAMS),
    queryFn: async () => (await window.media.query(LOCAL_LIBRARY_PARAMS)).items,
    staleTime: 0,
  });
}

export function useComicLaterItemsQuery(laterRefs: ComicHubRef[]) {
  const refsKey = laterRefs
    .map((ref) =>
      ref.kind === "local"
        ? `local:${ref.mediaId}`
        : `online:${ref.sourceId}:${ref.comicId}`,
    )
    .join("\n");
  return useQuery<HubCardItem[]>({
    queryKey: queryKeys.onlineComics.laterItems(refsKey),
    queryFn: async () => {
      if (!laterRefs.length) return [];
      const results = await Promise.allSettled(
        laterRefs.map((ref) =>
          ref.kind === "local"
            ? window.media.item(ref.mediaId)
            : api().details(ref),
        ),
      );
      return results.flatMap((result) =>
        result.status === "fulfilled" && result.value
          ? [result.value as HubCardItem]
          : [],
      );
    },
    staleTime: 30_000,
  });
}

export function useComicFollowItemsQuery(follows: ComicFollowState[]) {
  const followsKey = follows
    .map((state) => `${state.ref.sourceId}:${state.ref.comicId}`)
    .join("\n");
  return useQuery<OnlineComicDetails[]>({
    queryKey: queryKeys.onlineComics.followItems(followsKey),
    queryFn: async () => {
      if (!follows.length) return [];
      const values = await Promise.all(
        follows.map((state) =>
          api()
            .details(state.ref)
            .catch(() => undefined),
        ),
      );
      return values.filter(
        (value): value is OnlineComicDetails => value !== undefined,
      );
    },
    staleTime: 30_000,
  });
}

export function useComicCategoriesQuery(
  sourceId: string | undefined,
  hasCategories: boolean,
  logged: boolean | undefined,
) {
  return useQuery<{ sourceId: string; value: any } | undefined>({
    queryKey: queryKeys.onlineComics.categories(
      sourceId ?? "",
      Boolean(logged),
    ),
    queryFn: async () => {
      if (!sourceId) return undefined;
      const value = await api().categories(sourceId);
      return { sourceId, value };
    },
    enabled: Boolean(sourceId && hasCategories),
    staleTime: 60_000,
  });
}

export function useComicRepositoriesQuery(enabled: boolean) {
  return useQuery<string[]>({
    queryKey: queryKeys.onlineComics.repositories(),
    queryFn: () => api().repositories(),
    enabled,
    staleTime: 0,
  });
}

export function useComicDownloadDirectoryQuery() {
  return useQuery<string>({
    queryKey: queryKeys.onlineComics.downloadDirectory(),
    queryFn: () => api().downloadDirectory(),
    staleTime: 0,
  });
}

export function useRefreshComicHub() {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.onlineComics.all }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.libraries.queriesRoot(),
      }),
    ]);
  }, [queryClient]);
}

export function buildComicDownloadQueueGroups(
  tasks: ComicDownloadTask[],
  sources: ComicSourceInfo[],
): DownloadQueueGroup[] {
  const groups = new Map<string, ComicDownloadTask[]>();
  for (const task of tasks) {
    if (
      task.state !== "downloading" &&
      task.state !== "queued" &&
      task.state !== "paused" &&
      task.state !== "failed"
    )
      continue;
    const key = `${task.sourceId}\u0000${task.comicId}`;
    const group = groups.get(key) || [];
    group.push(task);
    groups.set(key, group);
  }
  return [...groups]
    .map(([id, entries]) => {
      const active = entries.filter(
        (task) => task.state === "downloading" || task.state === "queued",
      );
      const paused = entries.filter((task) => task.state === "paused");
      const failed = entries.filter((task) => task.state === "failed");
      const downloading = active.filter(
        (task) => task.state === "downloading",
      ).length;
      const queued = active.length - downloading;
      const pausedOnly = !!paused.length && !active.length && !failed.length;
      const failedOnly = !!failed.length && !active.length && !paused.length;
      const total = entries.reduce((sum, task) => sum + (task.total || 0), 0);
      const done = entries.reduce(
        (sum, task) => sum + Math.min(task.done || 0, task.total || 0),
        0,
      );
      const source = sources.find((entry) => entry.id === entries[0].sourceId);
      return {
        id,
        title: entries[0].comicTitle,
        subtitle: [
          source?.name,
          downloading ? `${downloading} 章下载中` : "",
          queued ? `${queued} 章排队` : "",
          paused.length ? `${paused.length} 章已暂停` : "",
          failed.length ? `${failed.length} 章失败` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        taskIds: entries.map((task) => task.id),
        activeTaskIds: active.map((task) => task.id),
        pausedTaskIds: paused.map((task) => task.id),
        failedTaskIds: failed.map((task) => task.id),
        failures: failed.map((task) => ({
          title: task.title,
          error: formatComicError(task.error || "下载失败"),
        })),
        downloading,
        queued,
        paused: paused.length,
        progress: total ? Math.round((done / total) * 100) : undefined,
        progressLabel: total
          ? `已下载 ${done} / ${total} 页${failedOnly ? " · 下载失败" : pausedOnly ? " · 已暂停" : ""}`
          : downloading
            ? "正在读取漫画页列表…"
            : failedOnly
              ? "下载失败"
              : pausedOnly
                ? "已暂停"
                : "等待开始",
      };
    })
    .sort((a, b) => {
      const rank = (group: DownloadQueueGroup) =>
        group.downloading > 0
          ? 0
          : group.queued > 0
            ? 1
            : group.paused > 0
              ? 2
              : 3;
      return rank(a) - rank(b);
    });
}

export function useDownloadedComicsView({
  downloaded,
  cards,
  sources,
  tasks,
  section,
  downloadSearch,
  downloadSourceFilter,
  downloadSort,
}: {
  downloaded: OnlineComic[];
  cards: OnlineComic[];
  sources: ComicSourceInfo[];
  tasks: ComicDownloadTask[];
  section: string;
  downloadSearch: string;
  downloadSourceFilter: string;
  downloadSort: string;
}) {
  const downloadCards = section === "downloads" ? cards : downloaded;
  const downloadSearchIndex = useMemo(
    () =>
      section === "downloads"
        ? downloadCards.map((comic) => ({
            comic,
            text: normalizedComicSearchText(comic),
          }))
        : [],
    [downloadCards, section],
  );
  const downloadTimes = useMemo(() => {
    const times = new Map<string, number>();
    for (const task of tasks) {
      if (task.state !== "completed") continue;
      const key = `${task.sourceId}\u0000${task.comicId}`;
      times.set(key, Math.max(times.get(key) || 0, task.createdAt || 0));
    }
    return times;
  }, [tasks]);
  const latestDownloadedCards = useMemo(
    () =>
      downloaded
        .map((comic, index) => ({ comic, index }))
        .sort(
          (a, b) =>
            (downloadTimes.get(`${b.comic.sourceId}\u0000${b.comic.comicId}`) ||
              0) -
              (downloadTimes.get(
                `${a.comic.sourceId}\u0000${a.comic.comicId}`,
              ) || 0) || a.index - b.index,
        )
        .map(({ comic }) => comic),
    [downloaded, downloadTimes],
  );
  const downloadSearchTerms = useMemo(
    () =>
      downloadSearch
        .normalize("NFKC")
        .toLocaleLowerCase()
        .trim()
        .split(/\s+/u)
        .filter(Boolean),
    [downloadSearch],
  );
  const downloadSearchMatches = useMemo(() => {
    const matches: typeof downloadSearchIndex = [];
    const counts = new Map<string, number>();
    for (const entry of downloadSearchIndex) {
      if (!downloadSearchTerms.every((term) => entry.text.includes(term)))
        continue;
      matches.push(entry);
      counts.set(
        entry.comic.sourceId,
        (counts.get(entry.comic.sourceId) || 0) + 1,
      );
    }
    return { matches, counts };
  }, [downloadSearchIndex, downloadSearchTerms]);
  const downloadSourceTabs = useMemo(() => {
    const sourceOrder = new Map(
      sources.map((source, index) => [source.id, index]),
    );
    return [...new Set(downloadCards.map((comic) => comic.sourceId))]
      .map((id) => ({
        id,
        count: downloadSearchMatches.counts.get(id) || 0,
        name: sources.find((source) => source.id === id)?.name || "未知来源",
      }))
      .sort((a, b) => {
        const orderA = sourceOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const orderB = sourceOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return orderA - orderB || a.name.localeCompare(b.name, "zh-CN");
      });
  }, [downloadCards, sources, downloadSearchMatches]);
  const filteredDownloadedCards = useMemo(() => {
    const results = downloadSearchMatches.matches
      .filter(
        ({ comic }) =>
          downloadSourceFilter === "all" ||
          comic.sourceId === downloadSourceFilter,
      )
      .map(({ comic }, index) => ({ comic, index }));
    results.sort((a, b) => {
      const titleOrder = a.comic.title.localeCompare(b.comic.title, "zh-CN");
      switch (downloadSort) {
        case "download-oldest":
          return (
            (downloadTimes.get(`${a.comic.sourceId}\u0000${a.comic.comicId}`) ||
              0) -
              (downloadTimes.get(
                `${b.comic.sourceId}\u0000${b.comic.comicId}`,
              ) || 0) || a.index - b.index
          );
        case "title-asc":
          return titleOrder || a.index - b.index;
        case "title-desc":
          return -titleOrder || a.index - b.index;
        case "pages-desc":
          return (
            (b.comic.maxPage || 0) - (a.comic.maxPage || 0) ||
            a.index - b.index
          );
        case "pages-asc":
          return (
            (a.comic.maxPage || 0) - (b.comic.maxPage || 0) ||
            a.index - b.index
          );
        case "rating-desc":
          return (
            (b.comic.stars || 0) - (a.comic.stars || 0) || a.index - b.index
          );
        case "rating-asc":
          return (
            (a.comic.stars || 0) - (b.comic.stars || 0) || a.index - b.index
          );
        case "download-newest":
        default:
          return (
            (downloadTimes.get(`${b.comic.sourceId}\u0000${b.comic.comicId}`) ||
              0) -
              (downloadTimes.get(
                `${a.comic.sourceId}\u0000${a.comic.comicId}`,
              ) || 0) || a.index - b.index
          );
      }
    });
    return results.map(({ comic }) => comic);
  }, [
    downloadSearchMatches,
    downloadSourceFilter,
    downloadSort,
    downloadTimes,
  ]);
  return {
    downloadSearchTerms,
    downloadSearchMatches,
    downloadSourceTabs,
    latestDownloadedCards,
    filteredDownloadedCards,
  };
}
