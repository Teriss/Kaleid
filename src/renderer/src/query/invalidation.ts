import type { QueryClient } from "@tanstack/react-query";
import type {
  AppAPI,
  IndexChange,
  OnlineChangeEvent,
} from "../../../shared/types";
import type { VideoAPI } from "../../../shared/video";
import { useDownloadsStore } from "../stores/downloadsStore";
import { queryKeys } from "./queryKeys";

export function invalidateForIndexChange(
  queryClient: QueryClient,
  change?: IndexChange,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.libraries.list() });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraries.statistics(),
  });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraries.queriesRoot(),
  });
  if (!change || change.structural) {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.libraries.foldersRoot(),
    });
  }
  if (change) {
    const touchedIds = new Set<string>([
      ...change.updated.map((item) => item.id),
      ...change.removedIds,
    ]);
    for (const id of touchedIds) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.libraries.item(id),
      });
    }
  }
}

export function invalidateForHistoryChange(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.history.all });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraries.queriesRoot(),
  });
}

export function invalidateForOnlineComicsChange(
  queryClient: QueryClient,
  event?: OnlineChangeEvent,
) {
  if (event?.download) {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.onlineComics.downloads(),
    });
    return;
  }
  void queryClient.invalidateQueries({ queryKey: queryKeys.onlineComics.all });
}

export function invalidateForOnlineNovelsChange(
  queryClient: QueryClient,
  event?: OnlineChangeEvent,
) {
  if (event?.download) {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.onlineNovels.downloads(),
    });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.onlineNovels.library("downloads"),
    });
    return;
  }
  void queryClient.invalidateQueries({ queryKey: queryKeys.onlineNovels.all });
}

export function subscribeMainInvalidations(
  queryClient: QueryClient,
  mediaApi: Pick<
    AppAPI,
    "onIndexChange" | "onHistoryChange" | "onlineComics" | "onlineNovels"
  > | undefined = typeof window !== "undefined" ? window.media : undefined,
  videoApi: Pick<VideoAPI, "onExports"> | undefined = typeof window !== "undefined"
    ? window.video
    : undefined,
): () => void {
  const unsubscribes: (() => void)[] = [];
  if (mediaApi?.onIndexChange) {
    unsubscribes.push(
      mediaApi.onIndexChange((change) =>
        invalidateForIndexChange(queryClient, change),
      ),
    );
  }
  if (mediaApi?.onHistoryChange) {
    unsubscribes.push(
      mediaApi.onHistoryChange(() => invalidateForHistoryChange(queryClient)),
    );
  }
  if (mediaApi?.onlineComics?.onChange) {
    unsubscribes.push(
      mediaApi.onlineComics.onChange((event) =>
        invalidateForOnlineComicsChange(queryClient, event),
      ),
    );
  }
  if (mediaApi?.onlineNovels?.onChange) {
    unsubscribes.push(
      mediaApi.onlineNovels.onChange((event) =>
        invalidateForOnlineNovelsChange(queryClient, event),
      ),
    );
  }
  if (videoApi?.onExports) {
    unsubscribes.push(
      videoApi.onExports((jobs) => {
        useDownloadsStore.getState().setVideoExports(jobs);
        queryClient.setQueryData(queryKeys.video.exports(), jobs);
      }),
    );
  }
  return () => {
    for (const dispose of unsubscribes) {
      dispose();
    }
  };
}
