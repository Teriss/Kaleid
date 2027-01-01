import { create } from "zustand";
import {
  DEFAULT_SETTINGS,
  type AppUpdateState,
  type Settings,
} from "../../../shared/types";

export interface SettingsStoreState {
  settings: Settings;
  loaded: boolean;
  updateState: AppUpdateState | null;
  hydrateSettings(settings: Settings): void;
  patchSettings(patch: Partial<Settings>): void;
  setUpdateState(updateState: AppUpdateState | null): void;
  reset(): void;
}

export const useSettingsStore = create<SettingsStoreState>((set) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  updateState: null,
  hydrateSettings: (settings) => set({ settings, loaded: true }),
  patchSettings: (patch) =>
    set((state) => ({
      settings: { ...state.settings, ...patch },
      loaded: true,
    })),
  setUpdateState: (updateState) => set({ updateState }),
  reset: () =>
    set({
      settings: DEFAULT_SETTINGS,
      loaded: false,
      updateState: null,
    }),
}));
