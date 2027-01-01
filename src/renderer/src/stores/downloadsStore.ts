import { create } from "zustand";
import type { ComicDownloadTask } from "../../../shared/onlineComics";
import type { NovelDownloadTask } from "../../../shared/onlineNovels";
import type { VideoExportJob } from "../../../shared/video";

export interface DownloadsStoreState {
  comicDownloads: ComicDownloadTask[];
  novelDownloads: NovelDownloadTask[];
  videoExports: VideoExportJob[];
  setComicDownloads(tasks: ComicDownloadTask[]): void;
  setNovelDownloads(tasks: NovelDownloadTask[]): void;
  setVideoExports(jobs: VideoExportJob[]): void;
  reset(): void;
}

export const useDownloadsStore = create<DownloadsStoreState>((set) => ({
  comicDownloads: [],
  novelDownloads: [],
  videoExports: [],
  setComicDownloads: (comicDownloads) => set({ comicDownloads }),
  setNovelDownloads: (novelDownloads) => set({ novelDownloads }),
  setVideoExports: (videoExports) => set({ videoExports }),
  reset: () =>
    set({
      comicDownloads: [],
      novelDownloads: [],
      videoExports: [],
    }),
}));

export function countActiveDownloads(state: Pick<
  DownloadsStoreState,
  "comicDownloads" | "novelDownloads" | "videoExports"
>): number {
  const activeComic = state.comicDownloads.filter(
    (task) => task.state === "queued" || task.state === "downloading",
  ).length;
  const activeNovel = state.novelDownloads.filter(
    (task) => task.state === "queued" || task.state === "downloading",
  ).length;
  const activeVideo = state.videoExports.filter(
    (job) => job.status === "queued" || job.status === "running",
  ).length;
  return activeComic + activeNovel + activeVideo;
}

export function countFailedDownloads(state: Pick<
  DownloadsStoreState,
  "comicDownloads" | "novelDownloads" | "videoExports"
>): number {
  const failedComic = state.comicDownloads.filter(
    (task) => task.state === "failed",
  ).length;
  const failedNovel = state.novelDownloads.filter(
    (task) => task.state === "failed",
  ).length;
  const failedVideo = state.videoExports.filter(
    (job) => job.status === "failed",
  ).length;
  return failedComic + failedNovel + failedVideo;
}
