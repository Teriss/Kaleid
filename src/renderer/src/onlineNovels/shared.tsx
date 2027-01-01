import { useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import {
  BookmarkPlus,
  Clock3,
  Compass,
  FolderDown,
  FolderOpen,
  Heart,
  Home,
  Search,
} from "lucide-react";
import type { BrowseMemory, MediaItem } from "../../../shared/types";
import type {
  NovelHubList,
  NovelSearchPage,
  OnlineNovel,
  OnlineNovelRef,
} from "../../../shared/onlineNovels";
import type { ReadingSearchPage } from "../../../shared/readingSearch";
import { Cover } from "../components";
import { useApp } from "../store";
import { useExternalMediaSource } from "../layouts/source";
import type { LayoutProps } from "../layouts/shared";
import { ReadingHubCards, ReadingResults } from "../ReadingHub";

export const api = () => window.media.onlineNovels;

export const errorText = (error: unknown) =>
  String(error instanceof Error ? error.message : error).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    "",
  );

export const refOf = (novel: OnlineNovel): OnlineNovelRef => ({
  sourceId: novel.sourceId,
  novelId: novel.novelId,
});

export const sameNovel = (a: OnlineNovelRef, b: OnlineNovelRef) =>
  a.sourceId === b.sourceId && a.novelId === b.novelId;

export type NovelCardItem = OnlineNovel | MediaItem;

export const isOnlineNovel = (item: NovelCardItem): item is OnlineNovel =>
  "novelId" in item;

export type NovelResultPreference = {
  layout: "grid" | "archiveShelf" | "carousel";
  mode: "pagination" | "waterfall";
};

export type NovelSearchState = ReadingSearchPage<OnlineNovel, NovelSearchPage>;

export interface NovelRepositoryEntry {
  name: string;
  url: string;
  version?: string;
  description?: string;
  id?: string;
  installedId?: string;
}

export const NOVEL_LIBRARY_KEYS = [
  "shelf",
  "readLater",
  "following",
  "history",
  "downloads",
] as const;

export type NovelLibraryKey = (typeof NOVEL_LIBRARY_KEYS)[number];
export type NovelHubActionList = NovelHubList;

export const retainedNovelSearchPages = new Map<string, NovelSearchState>();

export function preference<T>(key: string, fallback: T): T {
  try {
    return (
      JSON.parse(localStorage.getItem(`novel:${key}`) || "null") ?? fallback
    );
  } catch {
    return fallback;
  }
}

export function persistPreference(key: string, value: unknown): void {
  localStorage.setItem(`novel:${key}`, JSON.stringify(value));
}

export function novelSingleResultPreference(): NovelResultPreference {
  const fallback: NovelResultPreference = {
    layout: "grid",
    mode: "pagination",
  };
  try {
    let raw = localStorage.getItem("novel:single-result");
    if (!raw) {
      const legacyKeys = Object.keys(localStorage).filter((key) =>
        key.startsWith("novel:single-result:"),
      );
      raw = legacyKeys.length ? localStorage.getItem(legacyKeys[0]) : null;
      if (raw) localStorage.setItem("novel:single-result", raw);
    }
    const stored = JSON.parse(raw || "{}");
    return {
      layout: (["grid", "archiveShelf", "carousel"].includes(stored.layout)
        ? stored.layout
        : fallback.layout) as NovelResultPreference["layout"],
      mode: (stored.mode === "waterfall"
        ? "waterfall"
        : fallback.mode) as NovelResultPreference["mode"],
    };
  } catch {
    return fallback;
  }
}

export const NOVEL_MENU_ITEMS = [
  { section: "home", label: "首页", Icon: Home },
  { section: "discover", label: "发现", Icon: Compass },
  { section: "search", label: "搜索", Icon: Search },
  { section: "shelf", label: "书架", Icon: Heart },
  { section: "history", label: "最近阅读", Icon: Clock3 },
  { section: "readLater", label: "稍后阅读", Icon: BookmarkPlus },
  { section: "following", label: "追更", Icon: BookmarkPlus },
  { section: "downloads", label: "已下载", Icon: FolderDown },
  { section: "local", label: "本地小说", Icon: FolderOpen },
];

export function novelCardItem(novel: OnlineNovel): MediaItem {
  return {
    id: `novel-card:${novel.sourceId}:${novel.novelId}`,
    title: novel.title,
    type: "novel",
    path: "",
    folder: "",
    ext: "online",
    size: 0,
    modifiedAt: 0,
    addedAt: 0,
    favorite: Boolean(novel.favorite),
    missing: false,
    libraryIds: [],
    cover: novel.cover,
    remoteCover: novel.cover,
    // Cards use the controlled cover protocol; chapter refs are assigned only when opening the reader.
    remoteData: { novel },
  };
}

export function NovelCards({
  novels,
  open,
}: {
  novels: OnlineNovel[];
  open(novel: OnlineNovel): void;
}) {
  return (
    <ReadingHubCards
      items={novels}
      identity={(novel) => `${novel.sourceId}:${novel.novelId}`}
      title={(novel) => novel.title}
      cover={(novel) => <Cover item={novelCardItem(novel)} />}
      open={open}
      empty="暂无小说"
      large
    />
  );
}

export function NovelResults({
  novels,
  memory,
  remember,
  open,
  favorite,
  removeHistory,
  contextMenu,
  onReachEnd,
  onReachStart,
  change,
  onViewportAnchorChange,
}: {
  novels: OnlineNovel[];
  memory: BrowseMemory;
  remember(patch: Partial<BrowseMemory>): void;
  open(novel: OnlineNovel): void;
  favorite(novel: OnlineNovel): void;
  removeHistory?(novel: OnlineNovel): void;
  contextMenu?(novel: OnlineNovel, event: ReactMouseEvent): void;
  onReachEnd?(): void;
  onReachStart?(): void;
  change?: NovelSearchState["change"];
  onViewportAnchorChange?(item: MediaItem, index: number): void;
}) {
  const latestMemory = useRef(memory);
  latestMemory.current = { ...latestMemory.current, layout: memory.layout };
  const rememberResult = (patch: Partial<BrowseMemory>) => {
    latestMemory.current = { ...latestMemory.current, ...patch };
    remember(patch);
  };
  const items = useMemo(() => novels.map(novelCardItem), [novels]);
  const source = useExternalMediaSource(
    "results",
    "novel",
    items,
    latestMemory.current,
    change && {
      ...change,
      targetId: change.targetId && `novel-card:${change.targetId}`,
    },
  );
  const settings = useApp((state) => state.settings);
  const props: LayoutProps = {
    source,
    memory: latestMemory.current,
    remember: rememberResult,
    interactive: true,
    onReachEnd,
    onReachStart,
    onViewportAnchorChange,
    reducedMotion: settings.reducedMotion,
    open: (item) => open(item.remoteData!.novel),
    favorite: (item) => favorite(item.remoteData!.novel),
    removeRecent: removeHistory
      ? (item) => removeHistory(item.remoteData!.novel)
      : undefined,
    contextMenu: contextMenu
      ? (item, _index, event) => {
          const novel = item.remoteData?.novel as OnlineNovel | undefined;
          if (novel) contextMenu(novel, event);
        }
      : undefined,
    select: (item, index) =>
      rememberResult({ focusId: item.id, focusIndex: index }),
    selected: (item) => memory.focusId === item.id,
  };
  return (
    <div className="online-layout novel-results-layout">
      <ReadingResults props={props} layout={memory.layout} single />
    </div>
  );
}
