import { create } from "zustand";
import type { BrowseLocation } from "../../../shared/navigation";

export type AppOverlay =
  | "libraries"
  | "search"
  | "layout"
  | "settings"
  | "folders"
  | "music-account"
  | null;

export interface NavigationStoreState {
  scope: BrowseLocation;
  search: string;
  overlay: AppOverlay;
  settingsSection: string;
  canBack: boolean;
  setScope(scope: BrowseLocation): void;
  setSearch(search: string): void;
  setOverlay(overlay: AppOverlay): void;
  toggleOverlay(target: Exclude<AppOverlay, null>): void;
  closeOverlay(): void;
  setSettingsSection(section: string): void;
  setCanBack(canBack: boolean): void;
  resetNavigation(scope?: BrowseLocation): void;
}

export const DEFAULT_BROWSE_SCOPE: BrowseLocation = { view: "libraries" };

export const useNavigationStore = create<NavigationStoreState>((set) => ({
  scope: DEFAULT_BROWSE_SCOPE,
  search: "",
  overlay: null,
  settingsSection: "appearance",
  canBack: false,
  setScope: (scope) => set({ scope }),
  setSearch: (search) => set({ search }),
  setOverlay: (overlay) => set({ overlay }),
  toggleOverlay: (target) =>
    set((state) => ({
      overlay: state.overlay === target ? null : target,
    })),
  closeOverlay: () => set({ overlay: null }),
  setSettingsSection: (settingsSection) => set({ settingsSection }),
  setCanBack: (canBack) => set({ canBack }),
  resetNavigation: (scope = DEFAULT_BROWSE_SCOPE) =>
    set({
      scope,
      search: "",
      overlay: null,
      settingsSection: "appearance",
      canBack: false,
    }),
}));
