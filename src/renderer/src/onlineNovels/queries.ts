import { useEffect, useMemo, type MutableRefObject } from "react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { MediaItem, Progress } from "../../../shared/types";
import type {
  NovelDownloadTask,
  NovelFollowState,
  NovelHubList,
  NovelReaderState,
  NovelSourceInfo,
  OnlineNovel,
  OnlineNovelDetails,
  OnlineNovelRef,
} from "../../../shared/onlineNovels";
import { compareNovelTitles } from "../../../shared/novelDownloads";
import type { DownloadQueueGroup } from "../ReadingHub";
import { queryKeys } from "../query";
import { useDownloadsStore } from "../stores";
import { useApp } from "../store";
import {
  NOVEL_LIBRARY_KEYS,
  api,
  errorText,
  refOf,
  sameNovel,
  type NovelLibraryKey,
} from "./shared";

const LOCAL_NOVELS_QUERY_PARAMS = {
  type: "novel" as const,
  limit: 12,
  sort: "recent" as const,
};

export const novelDetailQueryKey = (
  sourceId: string,
  novelId: string,
  refresh: number,
) => [...queryKeys.onlineNovels.details(sourceId, novelId), refresh] as const;

// Intentionally outside `queryKeys.onlineNovels.all` so `novel:change`
// invalidations never refetch or remount an active reader session.
export const novelReaderQueryKey = (
  sourceId: string,
  novelId: string,
  chapterId: string,
  refresh: number,
) => ["onlineNovelReader", sourceId, novelId, chapterId, refresh] as const;

export const novelDownloadDirectoryQueryKey = () =>
  queryKeys.onlineNovels.downloadDirectory();

export const novelDownloadConcurrencyQueryKey = () =>
  queryKeys.onlineNovels.downloadConcurrency();

export function useNovelSourcesQuery() {
  return useQuery<NovelSourceInfo[]>({
    queryKey: queryKeys.onlineNovels.sources(),
    queryFn: () => api().sources(),
    staleTime: 30_000,
  });
}

export function useNovelDownloadsQuery() {
  const query = useQuery<NovelDownloadTask[]>({
    queryKey: queryKeys.onlineNovels.downloads(),
    queryFn: () => api().downloads(),
    staleTime: 0,
  });
  useEffect(() => {
    if (query.data) {
      useDownloadsStore.getState().setNovelDownloads(query.data);
    }
  }, [query.data]);
  return query;
}

export function useNovelFollowingQuery() {
  return useQuery<NovelFollowState[]>({
    queryKey: queryKeys.onlineNovels.following(),
    queryFn: () => api().following(),
    staleTime: 0,
  });
}

export function useNovelDownloadDirectoryQuery() {
  return useQuery<string>({
    queryKey: novelDownloadDirectoryQueryKey(),
    queryFn: () => api().downloadDirectory(),
    staleTime: 0,
  });
}

export function useNovelDownloadConcurrencyQuery() {
  return useQuery<number>({
    queryKey: novelDownloadConcurrencyQueryKey(),
    queryFn: () => api().getDownloadConcurrency(),
    staleTime: 0,
  });
}

export function useNovelRepositoriesQuery(enabled: boolean) {
  return useQuery<string[]>({
    queryKey: queryKeys.onlineNovels.repositories(),
    queryFn: () => api().repositories(),
    enabled,
    staleTime: 0,
  });
}

const EMPTY_NOVELS: OnlineNovel[] = [];

export function useNovelLibraryListsQuery() {
  const queries = useQueries({
    queries: NOVEL_LIBRARY_KEYS.map((key) => ({
      queryKey: queryKeys.onlineNovels.library(key),
      queryFn: () => api().library(key),
      staleTime: 0,
    })),
  });
  const dataTuple = NOVEL_LIBRARY_KEYS.map(
    (_key, index) => queries[index]?.data ?? EMPTY_NOVELS,
  );
  return useMemo(() => {
    const lists = {} as Record<NovelLibraryKey, OnlineNovel[]>;
    NOVEL_LIBRARY_KEYS.forEach((key, index) => {
      lists[key] = dataTuple[index];
    });
    return lists;
  }, dataTuple);
}

export function useLocalNovelsQuery() {
  return useQuery<MediaItem[]>({
    queryKey: queryKeys.libraries.query(LOCAL_NOVELS_QUERY_PARAMS),
    queryFn: async () =>
      (await window.media.query(LOCAL_NOVELS_QUERY_PARAMS)).items,
    staleTime: 0,
  });
}

export function useNovelDetailsQuery(
  ref: OnlineNovelRef | undefined,
  refresh: number,
  chapterId?: string,
) {
  const queryClient = useQueryClient();
  const queryKey = ref
    ? novelDetailQueryKey(ref.sourceId, ref.novelId, refresh)
    : (["onlineNovels", "details", "__none__"] as const);
  const query = useQuery<OnlineNovelDetails>({
    queryKey,
    queryFn: () => {
      // Initial mount or explicit refresh fetches remotely; background
      // `novel:change` invalidations re-read SQLite state without HTTP spam.
      const hasCached = Boolean(queryClient.getQueryData(queryKey));
      return api().details(ref!, !hasCached);
    },
    enabled: Boolean(ref && !chapterId),
    staleTime: Infinity,
    gcTime: 5 * 60_000,
  });
  return {
    details: ref ? query.data : undefined,
    isLoading: Boolean(ref && !chapterId) && query.isPending,
    error: query.error ? errorText(query.error) : "",
    refetch: query.refetch,
  };
}

export function useNovelReaderQuery({
  ref,
  chapterId,
  refresh,
  preparedReader,
  readerOverride,
}: {
  ref: OnlineNovelRef | undefined;
  chapterId: string | undefined;
  refresh: number;
  preparedReader: MutableRefObject<NovelReaderState | undefined>;
  readerOverride?: { id: string; progress: Progress };
}) {
  const queryClient = useQueryClient();
  const enabled = Boolean(ref && chapterId);
  const queryKey = enabled
    ? novelReaderQueryKey(ref!.sourceId, ref!.novelId, chapterId!, refresh)
    : (["onlineNovelReader", "__none__"] as const);

  const query = useQuery<NovelReaderState>({
    queryKey,
    queryFn: async () => {
      const prepared = preparedReader.current;
      if (
        prepared &&
        prepared.item.onlineNovelRef?.chapterId === chapterId &&
        sameNovel(prepared.details, ref!)
      ) {
        preparedReader.current = undefined;
        return prepared;
      }
      const value = await api().reader({ ...ref!, chapterId: chapterId! });
      if (readerOverride && readerOverride.id === chapterId) {
        value.item.progress = readerOverride.progress;
      }
      if (value.notice) {
        useApp.getState().notify(value.notice);
      }
      return value;
    },
    enabled,
    staleTime: Infinity,
    gcTime: 0,
  });

  useEffect(() => {
    if (!enabled) {
      queryClient.removeQueries({ queryKey: ["onlineNovelReader"] });
    }
  }, [enabled, queryClient]);

  return {
    reading: enabled ? query.data : undefined,
    isLoading: enabled && query.isPending,
    error: query.error ? errorText(query.error) : "",
  };
}

export function useNovelHubMutation(refresh: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      list,
      novel,
      value,
    }: {
      list: NovelHubList;
      novel: OnlineNovel;
      value: boolean;
    }) => {
      await api().hubSet(list, refOf(novel), value);
      return { list, novel, value };
    },
    onSuccess: ({ list, novel, value }) => {
      if (list === "shelf") {
        queryClient.setQueryData<OnlineNovelDetails | undefined>(
          novelDetailQueryKey(novel.sourceId, novel.novelId, refresh),
          (old) => (old ? { ...old, favorite: value } : old),
        );
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.onlineNovels.library(list),
      });
    },
  });
}

export function useCheckFollowingMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api().checkFollowing(),
    onSuccess: (follows) => {
      queryClient.setQueryData(queryKeys.onlineNovels.following(), follows);
    },
  });
}

export function buildDownloadQueueGroups(
  tasks: NovelDownloadTask[],
  sources: NovelSourceInfo[],
): DownloadQueueGroup[] {
  const groups = new Map<string, NovelDownloadTask[]>();
  for (const task of tasks) {
    // Keep failures visible until retried or explicitly removed.
    if (
      task.state !== "downloading" &&
      task.state !== "queued" &&
      task.state !== "paused" &&
      task.state !== "failed"
    )
      continue;
    const key = `${task.sourceId}\u0000${task.novelId}`;
    const group = groups.get(key) || [];
    group.push(task);
    groups.set(key, group);
  }
  return [...groups].map(([id, entries]) => {
    const active = entries.filter(
      (task) => task.state === "downloading" || task.state === "queued",
    );
    const paused = entries.filter((task) => task.state === "paused");
    const failed = entries.filter((task) => task.state === "failed");
    const waiting = active.filter((task) => task.retryAt && task.error).length;
    const downloading = active.filter(
      (task) => task.state === "downloading",
    ).length;
    const queued = active.length - downloading;
    const pausedOnly = !!paused.length && !active.length;
    const allNovelTasks = tasks.filter(
      (task) =>
        task.sourceId === entries[0].sourceId &&
        task.novelId === entries[0].novelId,
    );
    const completed = allNovelTasks.filter(
      (task) => task.state === "completed",
    ).length;
    const source = sources.find((entry) => entry.id === entries[0].sourceId);
    return {
      id,
      title: entries[0].novelTitle,
      subtitle: [
        source?.name,
        downloading ? `${downloading} 章下载中` : "",
        queued ? `${queued} 章排队` : "",
        paused.length ? `${paused.length} 章已暂停` : "",
        failed.length ? `${failed.length} 章失败` : "",
        waiting ? `${waiting} 章等待重试` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      taskIds: entries.map((task) => task.id),
      activeTaskIds: active.map((task) => task.id),
      pausedTaskIds: paused.map((task) => task.id),
      failedTaskIds: failed.map((task) => task.id),
      failures: failed.map((task) => ({
        title: task.title,
        error: task.error || "下载失败",
      })),
      downloading,
      queued,
      paused: paused.length,
      progress: (completed / allNovelTasks.length) * 100,
      progressLabel: `队列已完成 ${completed} / ${allNovelTasks.length} 章 · ${
        downloading
          ? "当前章节处理中"
          : waiting
            ? "等待重试"
            : pausedOnly
              ? "已暂停"
              : active.length
                ? "等待开始"
                : "下载失败"
      }`,
    };
  });
}

export function useDownloadedNovelsView({
  downloadedNovels,
  sources,
  tasks,
  section,
  downloadSearch,
  downloadSourceFilter,
  downloadSort,
}: {
  downloadedNovels: OnlineNovel[];
  sources: NovelSourceInfo[];
  tasks: NovelDownloadTask[];
  section: string;
  downloadSearch: string;
  downloadSourceFilter: string;
  downloadSort: string;
}) {
  const downloadSearchIndex = useMemo(
    () =>
      section === "downloads"
        ? downloadedNovels.map((novel) => ({
            novel,
            text: [
              novel.title,
              novel.author,
              novel.description,
              novel.updatedAt,
              novel.novelId,
            ]
              .filter(Boolean)
              .join("\n")
              .normalize("NFKC")
              .toLocaleLowerCase(),
          }))
        : [],
    [downloadedNovels, section],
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
        entry.novel.sourceId,
        (counts.get(entry.novel.sourceId) || 0) + 1,
      );
    }
    return { matches, counts };
  }, [downloadSearchIndex, downloadSearchTerms]);
  const downloadSourceTabs = useMemo(() => {
    const sourceOrder = new Map(
      sources.map((source, index) => [source.id, index]),
    );
    return [...new Set(downloadedNovels.map((novel) => novel.sourceId))]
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
  }, [downloadedNovels, sources, downloadSearchMatches]);
  const downloadTimes = useMemo(() => {
    const times = new Map<string, number>();
    for (const task of tasks) {
      if (task.state !== "completed") continue;
      const key = `${task.sourceId}\u0000${task.novelId}`;
      times.set(key, Math.max(times.get(key) || 0, task.createdAt || 0));
    }
    return times;
  }, [tasks]);
  const latestDownloadedNovels = useMemo(
    () =>
      downloadedNovels
        .map((novel, index) => ({ novel, index }))
        .sort((a, b) => {
          const timeA =
            downloadTimes.get(`${a.novel.sourceId}\u0000${a.novel.novelId}`) ||
            0;
          const timeB =
            downloadTimes.get(`${b.novel.sourceId}\u0000${b.novel.novelId}`) ||
            0;
          return timeB - timeA || a.index - b.index;
        })
        .map(({ novel }) => novel),
    [downloadedNovels, downloadTimes],
  );
  const filteredDownloadedNovels = useMemo(() => {
    const results = downloadSearchMatches.matches
      .filter(
        ({ novel }) =>
          downloadSourceFilter === "all" ||
          novel.sourceId === downloadSourceFilter,
      )
      .map(({ novel }, index) => ({ novel, index }));
    results.sort((a, b) => {
      const titleOrder = compareNovelTitles(a.novel.title, b.novel.title);
      const timeA =
        downloadTimes.get(`${a.novel.sourceId}\u0000${a.novel.novelId}`) || 0;
      const timeB =
        downloadTimes.get(`${b.novel.sourceId}\u0000${b.novel.novelId}`) || 0;
      switch (downloadSort) {
        case "download-oldest":
          return timeA - timeB || a.index - b.index;
        case "title-asc":
          return titleOrder || a.index - b.index;
        case "title-desc":
          return -titleOrder || a.index - b.index;
        case "download-newest":
        default:
          return timeB - timeA || a.index - b.index;
      }
    });
    return results.map(({ novel }) => novel);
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
    latestDownloadedNovels,
    filteredDownloadedNovels,
  };
}
