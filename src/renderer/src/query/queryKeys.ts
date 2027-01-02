import type { ComicHubList } from "../../../shared/onlineComics";
import type { NovelHubList } from "../../../shared/onlineNovels";
import type { MediaQuery } from "../../../shared/types";

export const queryKeys = {
  libraries: {
    all: ["libraries"] as const,
    list: () => ["libraries", "list"] as const,
    statistics: () => ["libraries", "statistics"] as const,
    foldersRoot: () => ["libraries", "folders"] as const,
    folders: (libraryId?: string) =>
      ["libraries", "folders", libraryId ?? "__all__"] as const,
    queriesRoot: () => ["libraries", "query"] as const,
    query: (params: MediaQuery) => ["libraries", "query", params] as const,
    item: (id: string) => ["libraries", "item", id] as const,
  },
  history: {
    all: ["history"] as const,
    recent: () => ["history", "recent"] as const,
  },
  settings: {
    all: ["settings"] as const,
    current: () => ["settings", "current"] as const,
    updateState: () => ["settings", "update-state"] as const,
    updatePackages: () => ["settings", "update-packages"] as const,
  },
  onlineComics: {
    all: ["onlineComics"] as const,
    sources: () => ["onlineComics", "sources"] as const,
    repositories: () => ["onlineComics", "repositories"] as const,
    library: (section: "shelf" | "history" | "downloads") =>
      ["onlineComics", "library", section] as const,
    hubList: (list: ComicHubList) => ["onlineComics", "hub", list] as const,
    laterItems: (refsKey: string) =>
      ["onlineComics", "hub", "readLaterItems", refsKey] as const,
    followItems: (followsKey: string) =>
      ["onlineComics", "hub", "followItems", followsKey] as const,
    categories: (sourceId: string, logged: boolean) =>
      ["onlineComics", "categories", sourceId, logged] as const,
    following: () => ["onlineComics", "following"] as const,
    downloads: () => ["onlineComics", "downloads"] as const,
    downloadDirectory: () => ["onlineComics", "downloadDirectory"] as const,
    details: (sourceId: string, comicId: string) =>
      ["onlineComics", "details", sourceId, comicId] as const,
  },
  onlineNovels: {
    all: ["onlineNovels"] as const,
    sources: () => ["onlineNovels", "sources"] as const,
    repositories: () => ["onlineNovels", "repositories"] as const,
    library: (section: NovelHubList | "history" | "downloads") =>
      ["onlineNovels", "library", section] as const,
    following: () => ["onlineNovels", "following"] as const,
    downloads: () => ["onlineNovels", "downloads"] as const,
    downloadDirectory: () => ["onlineNovels", "downloadDirectory"] as const,
    downloadConcurrency: () => ["onlineNovels", "downloadConcurrency"] as const,
    details: (sourceId: string, novelId: string) =>
      ["onlineNovels", "details", sourceId, novelId] as const,
  },
  music: {
    all: ["music"] as const,
    playlists: () => ["music", "playlists"] as const,
    session: () => ["music", "session"] as const,
    aiConfig: () => ["music", "ai-config"] as const,
    models: () => ["music", "models"] as const,
  },
  video: {
    all: ["video"] as const,
    exports: () => ["video", "exports"] as const,
  },
} as const;
