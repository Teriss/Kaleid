import { create } from "zustand";
import type { Library, MediaType, ScanStatus } from "../../../shared/types";

export const EMPTY_MEDIA_COUNTS: Record<MediaType, number> = {
  image: 0,
  music: 0,
  video: 0,
  novel: 0,
  comic: 0,
};

export interface LibraryStoreState {
  libraries: Library[];
  counts: Record<MediaType, number>;
  scans: Record<string, ScanStatus>;
  revision: number;
  setLibrarySnapshot(libraries: Library[], counts: Record<MediaType, number>): void;
  setScanStatus(status: ScanStatus): void;
  removeScanStatus(libraryId: string): void;
  touch(): void;
  reset(): void;
}

export const useLibraryStore = create<LibraryStoreState>((set) => ({
  libraries: [],
  counts: { ...EMPTY_MEDIA_COUNTS },
  scans: {},
  revision: 0,
  setLibrarySnapshot: (libraries, counts) =>
    set((state) => ({
      libraries,
      counts,
      revision: state.revision + 1,
    })),
  setScanStatus: (status) =>
    set((state) => ({
      scans: { ...state.scans, [status.libraryId]: status },
    })),
  removeScanStatus: (libraryId) =>
    set((state) => {
      if (!(libraryId in state.scans)) return state;
      const scans = { ...state.scans };
      delete scans[libraryId];
      return { scans };
    }),
  touch: () => set((state) => ({ revision: state.revision + 1 })),
  reset: () =>
    set({
      libraries: [],
      counts: { ...EMPTY_MEDIA_COUNTS },
      scans: {},
      revision: 0,
    }),
}));
