import fs from "node:fs/promises";
import path from "node:path";
import type {
  IndexChange,
  MediaItem,
  MediaQuery,
  MediaType,
} from "../../shared/types";
import { isWithin, normalized } from "../core";
import type { LibraryDbContext } from "./db";

type IndexedRow = Record<string, any>;

export interface FolderService {
  readonly folderTokens: Map<string, { libraryId: string; path: string }>;
  readonly folderIndexes: Map<string, ReturnType<FolderService["makeFolderIndex"]>>;
  getIndexVersion(): number;
  clearFolderIndexes(): void;
  clearAllFolderCaches(): void;
  makeFolderIndex(libraryId: string, type: MediaType): {
    lib: ReturnType<LibraryDbContext["library"]>;
    rows: IndexedRow[];
    nodes: Map<
      string,
      { path: string; rows: IndexedRow[]; children: Set<string> }
    >;
    roots: string[];
    comicBooks: Set<string>;
    summaries: Map<
      string,
      { count: number; first: IndexedRow; path: string }
    >;
    toFolderItem(directory: string, libraryId: string): MediaItem | undefined;
    lists: Map<string, MediaItem[]>;
  };
  folderIndex(
    libraryId: string,
    type: MediaType,
  ): ReturnType<FolderService["makeFolderIndex"]>;
  browse(q: MediaQuery): {
    scene?: "carousel" | "collection";
    items: MediaItem[];
    total: number;
    anchorIndex?: number;
  };
  resolveIds(ids: string[]): Array<
    | {
        id: string;
        path: string;
        title: string;
        kind: "folder";
        isDirectory: true;
        libraryIds: string[];
        type?: undefined;
        favorite?: undefined;
        missing?: undefined;
      }
    | {
        id: string;
        path: string;
        title: string;
        kind: "media";
        isDirectory: boolean;
        type: MediaType;
        favorite: boolean;
        missing: boolean;
        libraryIds: string[];
      }
  >;
  resolveBrowseLocation(id: string, folder?: string): Promise<string | null>;
  folders(libraryId?: string): unknown[];
}

export function createFolderService(ctx: LibraryDbContext): FolderService {
  const folderTokens = new Map<string, { libraryId: string; path: string }>();
  const folderIndexes = new Map<
    string,
    ReturnType<FolderService["makeFolderIndex"]>
  >();
  let indexVersion = 0;

  function makeFolderIndex(libraryId: string, type: MediaType) {
    const lib = ctx.library(libraryId);
    const rows = ctx.db
      .prepare(
        `SELECT m.* FROM media m JOIN memberships x ON x.mediaId=m.id
      WHERE x.libraryId=? AND m.type=? AND m.missing=0`,
      )
      .all(libraryId, type) as IndexedRow[];
    const normalizedRoots = lib.roots.map((root) => normalized(root));
    const allowedRows = rows.filter((row) =>
      normalizedRoots.some((root) => isWithin(root, row.path)),
    );
    const nodes = new Map<
      string,
      { path: string; rows: IndexedRow[]; children: Set<string> }
    >();
    const summaries = new Map<
      string,
      { count: number; first: IndexedRow; path: string }
    >();
    const comicBooks = new Set(
      allowedRows
        .filter((row) => row.ext === "folder")
        .map((row) => normalized(row.path)),
    );
    const ensure = (directory: string) => {
      const key = normalized(directory);
      if (!nodes.has(key))
        nodes.set(key, { path: directory, rows: [], children: new Set() });
      return nodes.get(key)!;
    };
    for (const root of normalizedRoots) ensure(root);
    for (const row of allowedRows) {
      const parent = normalized(row.folder);
      const root = normalizedRoots.find((candidate) =>
        isWithin(candidate, parent),
      );
      if (!root) continue;
      ensure(parent).rows.push(row);
      const mediaKey = normalized(row.path);
      let summaryDirectory =
        row.ext === "folder" ? normalized(row.path) : parent;
      while (isWithin(root, summaryDirectory)) {
        const previous = summaries.get(summaryDirectory);
        if (!previous)
          summaries.set(summaryDirectory, {
            count: 1,
            first: row,
            path: mediaKey,
          });
        else {
          previous.count++;
          if (
            mediaKey.localeCompare(previous.path, "zh-CN", { numeric: true }) <
            0
          ) {
            previous.first = row;
            previous.path = mediaKey;
          }
        }
        if (summaryDirectory === root) break;
        const parentPath = normalized(path.dirname(summaryDirectory));
        if (parentPath === summaryDirectory) break;
        summaryDirectory = parentPath;
      }
      let child = parent;
      while (child !== root) {
        const parentPath = normalized(path.dirname(child));
        if (!isWithin(root, parentPath) || parentPath === child) break;
        ensure(parentPath).children.add(child);
        child = parentPath;
      }
    }
    const folderItems = new Map<string, MediaItem>();
    const toFolderItem = (
      directory: string,
      libId: string,
    ): MediaItem | undefined => {
      const key = normalized(directory);
      const cached = folderItems.get(key);
      if (cached) return cached;
      const summary = summaries.get(key);
      if (!summary) return undefined;
      const first = summary.first;
      const id = ctx.hash(`folder:${libId}:${key}`);
      folderTokens.set(id, { libraryId: libId, path: directory });
      const value: MediaItem = {
        id,
        kind: "folder",
        folderCount: summary.count,
        type,
        title: path.basename(directory) || directory,
        path: directory,
        folder: path.dirname(directory),
        ext: "directory",
        size: 0,
        modifiedAt: first.modifiedAt,
        resourceVersion: JSON.parse(first.metadata).resourceVersion,
        addedAt: 0,
        cover: first.cover ?? undefined,
        favorite: false,
        missing: false,
        libraryIds: [libId],
      };
      folderItems.set(key, value);
      return value;
    };
    return {
      lib,
      rows: allowedRows,
      nodes,
      roots: normalizedRoots,
      comicBooks,
      summaries,
      toFolderItem,
      lists: new Map<string, MediaItem[]>(),
    };
  }

  function folderIndex(libraryId: string, type: MediaType) {
    const key = `${libraryId}:${type}`;
    let index = folderIndexes.get(key);
    if (!index) {
      index = makeFolderIndex(libraryId, type);
      folderIndexes.set(key, index);
    }
    return index;
  }

  function publishIndexChange(
    ids: string[],
    removedIds: string[] = [],
    structural = false,
    libraryIds: string[] = [],
    types: MediaType[] = [],
  ) {
    const unique = [...new Set(ids)];
    if (!unique.length && !removedIds.length) return;
    const updated = unique.slice(0, 500).flatMap((id) => {
      const row = ctx.db.prepare("SELECT * FROM media WHERE id=?").get(id);
      return row ? [ctx.rowItem(row)] : [];
    });
    folderIndexes.clear();
    if (!structural && !removedIds.length) {
      const affected = [...folderTokens.values()].filter((folder) =>
        updated.some(
          (entry) =>
            entry.libraryIds.includes(folder.libraryId) &&
            isWithin(folder.path, entry.path),
        ),
      );
      for (const folder of affected) {
        const lib = ctx.library(folder.libraryId);
        const entry = folderIndex(lib.id, lib.type).toFolderItem(
          folder.path,
          lib.id,
        );
        if (entry && !updated.some((it) => it.id === entry.id))
          updated.push(entry);
        if (updated.length >= 500) {
          structural = true;
          break;
        }
      }
    }
    const change: IndexChange = {
      version: ++indexVersion,
      libraryIds: [
        ...new Set([
          ...libraryIds,
          ...updated.flatMap((entry) => entry.libraryIds),
        ]),
      ],
      types: [...new Set([...types, ...updated.map((entry) => entry.type)])],
      updated,
      removedIds: [...new Set(removedIds)],
      structural: structural || unique.length > 500,
    };
    ctx.port.postMessage({ event: "index-change", data: change });
  }

  ctx.setIndexChangePublisher(publishIndexChange);

  function browse(q: MediaQuery) {
    if (!q.libraryId) return { items: [], total: 0 };
    const lib = ctx.library(q.libraryId);
    const type = q.type ?? lib.type;
    if (type !== lib.type) return { items: [], total: 0 };
    const index = folderIndex(q.libraryId, type);
    const current = q.folder ? normalized(q.folder) : undefined;
    if (current && !index.roots.some((root) => isWithin(root, current)))
      return { items: [], total: 0 };
    const isMultiRoot = index.roots.length > 1;
    let entries: MediaItem[] = [];
    if (!current && isMultiRoot) {
      const listKey = `@roots:${q.sort ?? "added"}`;
      entries =
        index.lists.get(listKey) ??
        index.roots
          .map((root) => index.toFolderItem(root, q.libraryId!))
          .filter((value): value is MediaItem => Boolean(value));
      if (q.sort === "name")
        entries.sort((a, b) =>
          a.title.localeCompare(b.title, "zh-CN", { numeric: true }),
        );
      index.lists.set(listKey, entries);
    } else {
      const directory = current ?? index.roots[0];
      if (!directory) return { items: [], total: 0 };
      const node = index.nodes.get(directory);
      if (!node) return { items: [], total: 0 };
      const directRows = node.rows;
      const listKey = `${directory}:${q.sort ?? "added"}`;
      entries = index.lists.get(listKey) ?? [];
      if (!index.lists.has(listKey)) {
        const compare = (a: MediaItem, b: MediaItem) => {
          if (q.sort === "name")
            return (
              a.title.localeCompare(b.title, "zh-CN", { numeric: true }) ||
              a.id.localeCompare(b.id)
            );
          if (q.sort === "recent")
            return (
              (b.lastOpened ?? 0) - (a.lastOpened ?? 0) ||
              a.id.localeCompare(b.id)
            );
          return b.addedAt - a.addedAt || a.id.localeCompare(b.id);
        };
        const isCollection = (dir: string) => {
          const child = index.nodes.get(normalized(dir));
          return Boolean(
            child &&
              (child.children.size > 0 ||
                child.rows.some(
                  (row) =>
                    row.ext === "folder" &&
                    normalized(row.path) !== normalized(dir),
                )),
          );
        };
        const files = [...directRows]
          .filter(
            (row) =>
              !(
                type === "comic" &&
                row.ext === "folder" &&
                isCollection(row.path)
              ),
          )
          .sort((a, b) => {
            if (q.sort === "name")
              return (
                a.title.localeCompare(b.title, "zh-CN", { numeric: true }) ||
                a.id.localeCompare(b.id)
              );
            if (q.sort === "recent")
              return (
                (b.lastOpened ?? 0) - (a.lastOpened ?? 0) ||
                a.id.localeCompare(b.id)
              );
            return b.addedAt - a.addedAt || a.id.localeCompare(b.id);
          })
          .map(ctx.rowItem);
        const children = [...node.children]
          .filter(
            (child) => !index.comicBooks.has(child) || isCollection(child),
          )
          .map((child) => index.toFolderItem(child, q.libraryId!))
          .filter((value): value is MediaItem => Boolean(value));
        if (q.sort === "name") children.sort(compare);
        entries =
          q.sort === "name"
            ? [...files, ...children].sort(compare)
            : [...files, ...children];
        if (
          type === "comic" &&
          (isCollection(directory) || index.roots.includes(directory))
        ) {
          const ownBook = index.rows.find(
            (row) => row.ext === "folder" && normalized(row.path) === directory,
          );
          if (ownBook)
            entries.unshift({ ...ctx.rowItem(ownBook), title: "本目录漫画" });
        }
        index.lists.set(listKey, entries);
      }
    }
    const offset = Math.max(0, q.offset ?? 0);
    const limit = Math.min(200, Math.max(1, q.limit ?? 80));
    const anchorIndex = q.anchorId
      ? entries.findIndex((entry) => entry.id === q.anchorId)
      : -1;
    return {
      scene: (entries.length && entries.every((entry) => Boolean(entry.kind))
        ? "carousel"
        : "collection") as "carousel" | "collection",
      items: entries.slice(offset, offset + limit),
      total: entries.length,
      anchorIndex: anchorIndex >= 0 ? anchorIndex : undefined,
    };
  }

  function resolveIds(ids: string[]) {
    if (!Array.isArray(ids) || ids.length > 10000)
      throw new Error("选择数量超出限制");
    const unique = [...new Set(ids)];
    return unique.map((id) => {
      const folder = folderTokens.get(id);
      if (folder) {
        const lib = ctx.library(folder.libraryId);
        if (!lib.roots.some((root) => isWithin(root, folder.path)))
          throw new Error("文件夹不在授权范围内");
        return {
          id,
          path: folder.path,
          title: path.basename(folder.path),
          kind: "folder" as const,
          isDirectory: true as const,
          libraryIds: [folder.libraryId],
        };
      }
      const media = ctx.item(id);
      return {
        id,
        path: media.path,
        title: media.title,
        kind: "media" as const,
        isDirectory: media.ext === "folder",
        type: media.type,
        favorite: media.favorite,
        missing: media.missing,
        libraryIds: media.libraryIds,
      };
    });
  }

  async function resolveBrowseLocation(id: string, folder?: string) {
    const lib = ctx.library(id);
    if (!folder) return null;
    let directory = normalized(folder);
    const root = lib.roots.find((candidate) => isWithin(candidate, directory));
    if (!root) return null;
    while (directory !== normalized(root)) {
      try {
        if ((await fs.stat(directory)).isDirectory()) return directory;
      } catch (error: any) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR")
          return directory;
      }
      directory = normalized(path.dirname(directory));
    }
    return lib.roots.length > 1 ? normalized(root) : null;
  }

  function folders(libraryId?: string) {
    return ctx.db
      .prepare(
        `SELECT m.folder AS path,COUNT(*) AS count FROM media m WHERE ${libraryId ? "EXISTS(SELECT 1 FROM memberships s WHERE s.mediaId=m.id AND s.libraryId=?)" : "EXISTS(SELECT 1 FROM memberships s WHERE s.mediaId=m.id)"} GROUP BY m.folder ORDER BY m.folder`,
      )
      .all(...(libraryId ? [libraryId] : []));
  }

  return {
    folderTokens,
    folderIndexes,
    getIndexVersion: () => indexVersion,
    clearFolderIndexes: () => folderIndexes.clear(),
    clearAllFolderCaches: () => {
      folderIndexes.clear();
      folderTokens.clear();
    },
    makeFolderIndex,
    folderIndex,
    browse,
    resolveIds,
    resolveBrowseLocation,
    folders,
  };
}
