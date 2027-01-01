import {
  Clapperboard,
  Disc3,
  Grid2X2,
  Images,
  Layers3,
  List,
  PanelsTopLeft,
} from "lucide-react";
import type { Library, MediaItem } from "../../../shared/types";
import type { PagedMediaSource } from "../layouts/source";
import type { AppOverlay } from "../stores";

export type Overlay = AppOverlay;

export const LAYOUTS = [
  { id: "bravais", label: "Bravais 墙面", icon: PanelsTopLeft },
  { id: "spatial", label: "空间网格", icon: Layers3 },
  { id: "grid", label: "标准网格", icon: Grid2X2 },
  { id: "gallery", label: "等高画廊", icon: Grid2X2 },
  { id: "verticalGallery", label: "等宽画廊", icon: Grid2X2 },
  { id: "carousel", label: "封面流", icon: List },
  { id: "archiveShelf", label: "立体书架", icon: Layers3 },
  { id: "recordCrate", label: "唱片箱", icon: Disc3 },
  { id: "screeningRoom", label: "放映厅", icon: Clapperboard },
  { id: "photoLightbox", label: "摄影灯箱", icon: Images },
] as const;

export interface ViewerSession {
  historyRestore?: boolean;
  item: MediaItem;
  index: number;
  source?: PagedMediaSource;
}

export interface CardVideoSession {
  id: string;
  item: MediaItem;
  anchorId: string;
  expanded: boolean;
  origin: string;
}

export interface VideoPlaybackSession {
  item: MediaItem;
  sort: "name" | "added" | "recent";
}

export interface FocusedEntry {
  item: MediaItem;
  index: number;
  queryKey: string;
}

export interface ContextMenuState {
  x: number;
  y: number;
  item: MediaItem;
  index: number;
}

export interface TrashPreviewEntry {
  title: string;
  isDirectory: boolean;
}

export interface ContextMenuTriggerEvent {
  clientX: number;
  clientY: number;
  preventDefault(): void;
  stopPropagation(): void;
}

export function renameBaseName(item: MediaItem): string {
  const name = item.path.split(/[\\/]/).at(-1) || item.title;
  if (item.kind === "folder" || item.ext === "folder") return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

export function pathContains(
  parentPath: string,
  candidatePath: string,
): boolean {
  const parent = parentPath.replace(/[\\/]+$/, "").toLowerCase();
  const candidate = candidatePath.replace(/[\\/]+$/, "").toLowerCase();
  if (parent === candidate) return true;
  const separator = parent.includes("\\") ? "\\" : "/";
  return candidate.startsWith(`${parent}${separator}`);
}

export function isProtectedRoot(
  item: MediaItem,
  libraries: readonly Library[],
): boolean {
  const target = item.path.replace(/[\\/]+$/, "").toLowerCase();
  return item.libraryIds.some((id) => {
    const library = libraries.find((entry) => entry.id === id);
    return (
      library?.roots.some((root) => {
        const source = root.replace(/[\\/]+$/, "").toLowerCase();
        if (target === source) return true;
        const separator = source.includes("\\") ? "\\" : "/";
        return source.startsWith(`${target}${separator}`);
      }) ?? false
    );
  });
}
