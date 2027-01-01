import { create } from "zustand";
import {
  limitReadingSearchHistory,
  normalizeReadingSearchTerms,
} from "../../../shared/readingSearch";
import {
  COMIC_SEARCH_HISTORY_COLLAPSED_KEY,
  COMIC_SEARCH_HISTORY_KEY,
  COMIC_SEARCH_HISTORY_PINNED_KEY,
  MAX_COMIC_SEARCH_HISTORY,
  loadStoredComicResultPreference,
  type HubCardItem,
} from "./shared";

const VALID_DOWNLOAD_SORTS = new Set([
  "download-newest",
  "download-oldest",
  "title-asc",
  "title-desc",
  "pages-desc",
  "pages-asc",
  "rating-desc",
  "rating-asc",
]);

function initialDownloadSort(): string {
  const saved = localStorage.getItem("comic:downloads-sort");
  return VALID_DOWNLOAD_SORTS.has(saved || "") ? saved! : "download-newest";
}

function initialSourceSort(): "default" | "name-asc" | "name-desc" | "custom" {
  const saved = localStorage.getItem("comic:home-source-sort");
  return saved === "name-asc" || saved === "name-desc" || saved === "custom"
    ? saved
    : "default";
}

function initialSourceOrder(): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem("comic:home-source-order") || "[]",
    );
    return Array.isArray(saved)
      ? saved.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function initialCollapsedHome(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem("comic:home-collapsed") || "{}");
  } catch {
    return {};
  }
}

function initialSearchHistory(): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(COMIC_SEARCH_HISTORY_KEY) || "[]",
    );
    return normalizeReadingSearchTerms(saved).slice(0, MAX_COMIC_SEARCH_HISTORY);
  } catch {
    return [];
  }
}

function initialPinnedSearchHistory(history: string[]): string[] {
  try {
    const pinned = normalizeReadingSearchTerms(
      JSON.parse(localStorage.getItem(COMIC_SEARCH_HISTORY_PINNED_KEY) || "[]"),
    );
    return pinned.filter((term) => history.includes(term));
  } catch {
    return [];
  }
}

function initialSearchHistoryCollapsed(): boolean {
  try {
    return localStorage.getItem(COMIC_SEARCH_HISTORY_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

export type ComicSourceSort = "default" | "name-asc" | "name-desc" | "custom";

export interface ComicHubMenuState {
  x: number;
  y: number;
  item: HubCardItem;
}

export interface OnlineComicsUIState {
  comicMenuOpen: boolean;
  sourceQuickMenuOpen: boolean;
  downloadQueueOpen: boolean;
  downloadSourceFilter: string;
  downloadSort: string;
  downloadSearchOpen: boolean;
  downloadSearch: string;
  sourceSort: ComicSourceSort;
  sourceOrder: string[];
  collapsedHome: Record<string, boolean>;
  resultLayout: "grid" | "archiveShelf" | "carousel";
  resultMode: "pagination" | "waterfall";
  searchHistory: string[];
  pinnedSearchHistory: string[];
  searchHistoryCollapsed: boolean;
  hubMenu?: ComicHubMenuState;
  setComicMenuOpen(open: boolean): void;
  setSourceQuickMenuOpen(open: boolean): void;
  toggleSourceQuickMenuOpen(): void;
  setDownloadQueueOpen(open: boolean): void;
  setDownloadSourceFilter(filter: string): void;
  setDownloadSort(sort: string): void;
  setDownloadSearchOpen(open: boolean): void;
  setDownloadSearch(value: string): void;
  resetDownloadsFilter(): void;
  setSourceSort(sort: ComicSourceSort): void;
  setSourceOrder(order: string[]): void;
  toggleHomeSection(key: string): void;
  setResultPresentation(
    layout: "grid" | "archiveShelf" | "carousel",
    mode: "pagination" | "waterfall",
  ): void;
  rememberSearch(term: string): void;
  removeSearchHistoryItem(term: string): void;
  togglePinnedSearchHistory(term: string): void;
  clearSearchHistory(): void;
  setSearchHistoryCollapsed(collapsed: boolean): void;
  setHubMenu(menu?: ComicHubMenuState): void;
}

const bootSearchHistory = initialSearchHistory();
const bootPresentation = loadStoredComicResultPreference();

export const useOnlineComicsStore = create<OnlineComicsUIState>((set) => ({
  comicMenuOpen: false,
  sourceQuickMenuOpen: false,
  downloadQueueOpen: false,
  downloadSourceFilter: "all",
  downloadSort: initialDownloadSort(),
  downloadSearchOpen: false,
  downloadSearch: "",
  sourceSort: initialSourceSort(),
  sourceOrder: initialSourceOrder(),
  collapsedHome: initialCollapsedHome(),
  resultLayout: bootPresentation.resultLayout,
  resultMode: bootPresentation.resultMode,
  searchHistory: bootSearchHistory,
  pinnedSearchHistory: initialPinnedSearchHistory(bootSearchHistory),
  searchHistoryCollapsed: initialSearchHistoryCollapsed(),
  hubMenu: undefined,
  setComicMenuOpen: (comicMenuOpen) => set({ comicMenuOpen }),
  setSourceQuickMenuOpen: (sourceQuickMenuOpen) => set({ sourceQuickMenuOpen }),
  toggleSourceQuickMenuOpen: () =>
    set((state) => ({ sourceQuickMenuOpen: !state.sourceQuickMenuOpen })),
  setDownloadQueueOpen: (downloadQueueOpen) => set({ downloadQueueOpen }),
  setDownloadSourceFilter: (downloadSourceFilter) =>
    set({ downloadSourceFilter }),
  setDownloadSort: (downloadSort) => {
    localStorage.setItem("comic:downloads-sort", downloadSort);
    set({ downloadSort });
  },
  setDownloadSearchOpen: (downloadSearchOpen) => set({ downloadSearchOpen }),
  setDownloadSearch: (downloadSearch) => set({ downloadSearch }),
  resetDownloadsFilter: () =>
    set({
      downloadSearchOpen: false,
      downloadSearch: "",
      downloadSourceFilter: "all",
    }),
  setSourceSort: (sourceSort) => {
    localStorage.setItem("comic:home-source-sort", sourceSort);
    set({ sourceSort });
  },
  setSourceOrder: (sourceOrder) => {
    localStorage.setItem("comic:home-source-order", JSON.stringify(sourceOrder));
    set({ sourceOrder });
  },
  toggleHomeSection: (key) =>
    set((state) => {
      const next = {
        ...state.collapsedHome,
        [key]: !state.collapsedHome[key],
      };
      localStorage.setItem("comic:home-collapsed", JSON.stringify(next));
      return { collapsedHome: next };
    }),
  setResultPresentation: (resultLayout, resultMode) => {
    let stored: Record<string, unknown> = {};
    try {
      stored = JSON.parse(localStorage.getItem("comic:single-result") || "{}");
    } catch {}
    localStorage.setItem(
      "comic:single-result",
      JSON.stringify({
        ...stored,
        layout: resultLayout,
        mode: resultMode,
      }),
    );
    set({ resultLayout, resultMode });
  },
  rememberSearch: (term) => {
    if (!term) return;
    set((state) => {
      const next = limitReadingSearchHistory(
        [term, ...state.searchHistory.filter((item) => item !== term)],
        state.pinnedSearchHistory,
        MAX_COMIC_SEARCH_HISTORY,
      );
      try {
        localStorage.setItem(COMIC_SEARCH_HISTORY_KEY, JSON.stringify(next));
      } catch {}
      return { searchHistory: next };
    });
  },
  removeSearchHistoryItem: (term) =>
    set((state) => {
      const nextHistory = state.searchHistory.filter((item) => item !== term);
      const nextPinned = state.pinnedSearchHistory.filter(
        (item) => item !== term,
      );
      try {
        localStorage.setItem(
          COMIC_SEARCH_HISTORY_KEY,
          JSON.stringify(nextHistory),
        );
        localStorage.setItem(
          COMIC_SEARCH_HISTORY_PINNED_KEY,
          JSON.stringify(nextPinned),
        );
      } catch {}
      return { searchHistory: nextHistory, pinnedSearchHistory: nextPinned };
    }),
  togglePinnedSearchHistory: (term) =>
    set((state) => {
      const next = state.pinnedSearchHistory.includes(term)
        ? state.pinnedSearchHistory.filter((item) => item !== term)
        : [...state.pinnedSearchHistory, term];
      try {
        localStorage.setItem(
          COMIC_SEARCH_HISTORY_PINNED_KEY,
          JSON.stringify(next),
        );
      } catch {}
      return { pinnedSearchHistory: next };
    }),
  clearSearchHistory: () => {
    try {
      localStorage.setItem(COMIC_SEARCH_HISTORY_KEY, "[]");
      localStorage.setItem(COMIC_SEARCH_HISTORY_PINNED_KEY, "[]");
    } catch {}
    set({ searchHistory: [], pinnedSearchHistory: [] });
  },
  setSearchHistoryCollapsed: (searchHistoryCollapsed) => {
    try {
      localStorage.setItem(
        COMIC_SEARCH_HISTORY_COLLAPSED_KEY,
        String(searchHistoryCollapsed),
      );
    } catch {}
    set({ searchHistoryCollapsed });
  },
  setHubMenu: (hubMenu) => set({ hubMenu }),
}));
