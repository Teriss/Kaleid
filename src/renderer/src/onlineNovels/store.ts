import { create } from "zustand";
import type { NovelSourceId } from "../../../shared/onlineNovels";
import { normalizeReadingSearchTerms } from "../../../shared/readingSearch";
import {
  novelSingleResultPreference,
  persistPreference,
  preference,
  type NovelCardItem,
  type NovelResultPreference,
} from "./shared";

const VALID_DOWNLOAD_SORTS = new Set([
  "download-newest",
  "download-oldest",
  "title-asc",
  "title-desc",
]);

function initialDownloadSort(): string {
  const saved = preference("downloads-sort", "download-newest");
  return VALID_DOWNLOAD_SORTS.has(saved) ? saved : "download-newest";
}

function initialSearchHistory(): string[] {
  return normalizeReadingSearchTerms(preference("search-history", []));
}

function initialPinnedSearchHistory(): string[] {
  const history = initialSearchHistory();
  return normalizeReadingSearchTerms(
    preference("search-history-pinned", []),
  ).filter((term) => history.includes(term));
}

export interface HubMenuState {
  x: number;
  y: number;
  item: NovelCardItem;
}

export interface OnlineNovelsUIState {
  menuOpen: boolean;
  sourceMenuOpen: boolean;
  downloadQueueOpen: boolean;
  downloadSourceFilter: string;
  downloadSearchOpen: boolean;
  downloadSearch: string;
  downloadSort: string;
  sourceSort: string;
  sourceOrder: string[];
  collapsedHome: Record<string, boolean>;
  searchHistory: string[];
  pinnedSearchHistory: string[];
  searchHistoryCollapsed: boolean;
  resultPreference: NovelResultPreference;
  editingSource?: NovelSourceId;
  sourceImportOpen: boolean;
  loginSource?: NovelSourceId;
  hubMenu?: HubMenuState;
  refresh: number;
  setMenuOpen(open: boolean): void;
  setSourceMenuOpen(open: boolean): void;
  toggleSourceMenuOpen(): void;
  setDownloadQueueOpen(open: boolean): void;
  setDownloadSourceFilter(filter: string): void;
  setDownloadSearchOpen(open: boolean): void;
  setDownloadSearch(value: string): void;
  resetDownloadsFilter(): void;
  setDownloadSort(sort: string): void;
  setSourceSort(sort: string): void;
  setSourceOrder(order: string[]): void;
  toggleCollapsedHome(key: string): void;
  setSearchHistory(history: string[]): void;
  setPinnedSearchHistory(pinned: string[]): void;
  togglePinnedSearchHistory(term: string): void;
  clearSearchHistory(): void;
  removeSearchHistoryItem(term: string): void;
  toggleSearchHistoryCollapsed(): void;
  setResultPreference(value: NovelResultPreference): void;
  reloadResultPreference(): void;
  setEditingSource(id?: NovelSourceId): void;
  setSourceImportOpen(open: boolean): void;
  setLoginSource(id?: NovelSourceId): void;
  setHubMenu(menu?: HubMenuState): void;
  bumpRefresh(): void;
}

export const useOnlineNovelsStore = create<OnlineNovelsUIState>((set) => ({
  menuOpen: false,
  sourceMenuOpen: false,
  downloadQueueOpen: false,
  downloadSourceFilter: "all",
  downloadSearchOpen: false,
  downloadSearch: "",
  downloadSort: initialDownloadSort(),
  sourceSort: preference<string>("home-source-sort", "default"),
  sourceOrder: preference<string[]>("home-source-order", []),
  collapsedHome: preference<Record<string, boolean>>("home-collapsed", {}),
  searchHistory: initialSearchHistory(),
  pinnedSearchHistory: initialPinnedSearchHistory(),
  searchHistoryCollapsed: preference("search-history-collapsed", false),
  resultPreference: novelSingleResultPreference(),
  editingSource: undefined,
  sourceImportOpen: false,
  loginSource: undefined,
  hubMenu: undefined,
  refresh: 0,
  setMenuOpen: (menuOpen) => set({ menuOpen }),
  setSourceMenuOpen: (sourceMenuOpen) => set({ sourceMenuOpen }),
  toggleSourceMenuOpen: () =>
    set((state) => ({ sourceMenuOpen: !state.sourceMenuOpen })),
  setDownloadQueueOpen: (downloadQueueOpen) => set({ downloadQueueOpen }),
  setDownloadSourceFilter: (downloadSourceFilter) =>
    set({ downloadSourceFilter }),
  setDownloadSearchOpen: (downloadSearchOpen) => set({ downloadSearchOpen }),
  setDownloadSearch: (downloadSearch) => set({ downloadSearch }),
  resetDownloadsFilter: () =>
    set({
      downloadSearchOpen: false,
      downloadSearch: "",
      downloadSourceFilter: "all",
    }),
  setDownloadSort: (downloadSort) => {
    persistPreference("downloads-sort", downloadSort);
    set({ downloadSort });
  },
  setSourceSort: (sourceSort) => {
    persistPreference("home-source-sort", sourceSort);
    set({ sourceSort });
  },
  setSourceOrder: (sourceOrder) => {
    persistPreference("home-source-order", sourceOrder);
    set({ sourceOrder });
  },
  toggleCollapsedHome: (key) =>
    set((state) => {
      const next = {
        ...state.collapsedHome,
        [key]: !state.collapsedHome[key],
      };
      persistPreference("home-collapsed", next);
      return { collapsedHome: next };
    }),
  setSearchHistory: (searchHistory) => {
    persistPreference("search-history", searchHistory);
    set({ searchHistory });
  },
  setPinnedSearchHistory: (pinnedSearchHistory) => {
    persistPreference("search-history-pinned", pinnedSearchHistory);
    set({ pinnedSearchHistory });
  },
  togglePinnedSearchHistory: (term) =>
    set((state) => {
      const next = state.pinnedSearchHistory.includes(term)
        ? state.pinnedSearchHistory.filter((value) => value !== term)
        : [...state.pinnedSearchHistory, term];
      persistPreference("search-history-pinned", next);
      return { pinnedSearchHistory: next };
    }),
  clearSearchHistory: () => {
    persistPreference("search-history", []);
    persistPreference("search-history-pinned", []);
    set({ searchHistory: [], pinnedSearchHistory: [] });
  },
  removeSearchHistoryItem: (term) =>
    set((state) => {
      const nextHistory = state.searchHistory.filter((value) => value !== term);
      const nextPinned = state.pinnedSearchHistory.filter(
        (value) => value !== term,
      );
      persistPreference("search-history", nextHistory);
      persistPreference("search-history-pinned", nextPinned);
      return { searchHistory: nextHistory, pinnedSearchHistory: nextPinned };
    }),
  toggleSearchHistoryCollapsed: () =>
    set((state) => {
      const next = !state.searchHistoryCollapsed;
      persistPreference("search-history-collapsed", next);
      return { searchHistoryCollapsed: next };
    }),
  setResultPreference: (resultPreference) => {
    persistPreference("single-result", resultPreference);
    set({ resultPreference });
  },
  reloadResultPreference: () =>
    set({ resultPreference: novelSingleResultPreference() }),
  setEditingSource: (editingSource) => set({ editingSource }),
  setSourceImportOpen: (sourceImportOpen) => set({ sourceImportOpen }),
  setLoginSource: (loginSource) => set({ loginSource }),
  setHubMenu: (hubMenu) => set({ hubMenu }),
  bumpRefresh: () => set((state) => ({ refresh: state.refresh + 1 })),
}));
