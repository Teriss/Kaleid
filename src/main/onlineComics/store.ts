import { createHash } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ComicBookmark,
  Progress,
} from "../../shared/types";
import type {
  ComicHubList,
  ComicHubRef,
  OnlineChapterRef,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../shared/onlineComics";
import {
  UnifiedDatabase,
  flattenComicTags,
  openUnifiedDatabase,
  type FtsSearchResult,
} from "../db";
import type {
  Asset,
  Download,
  FollowRecord,
  HubRecord,
  SavedComic,
} from "./types";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const comicKey = (ref: OnlineComicRef) =>
  digest(JSON.stringify([ref.sourceId, ref.comicId]));
export const chapterKey = (ref: OnlineChapterRef) =>
  digest(JSON.stringify([ref.sourceId, ref.comicId, ref.chapterId]));

interface StoredSourceRow {
  id: string;
  source_key: string;
  name: string;
  url: string;
  hash: string;
  script: string;
  enabled: number;
  meta_json: string;
  secret: string;
  error: string | null;
  has_update: number;
  image_epoch: string | null;
  extra_json: string;
}

interface StoredComicRow {
  comic_key: string;
  source_id: string;
  comic_id: string;
  title: string;
  subtitle: string | null;
  cover: string;
  description: string | null;
  uploader: string | null;
  favorite: number;
  opened_at: number | null;
  last_chapter_id: string | null;
  details_json: string;
  preferences_json: string | null;
}

interface StoredDownloadRow {
  id: string;
  comic_key: string;
  source_id: string;
  comic_id: string;
  chapter_id: string | null;
  title: string;
  comic_title: string;
  state: Download["state"];
  done: number;
  total: number;
  error: string | null;
  directory: string;
  pages_json: string;
  created_at: number;
}

interface StoredFollowRow {
  follow_id: string;
  source_id: string;
  comic_id: string;
  added_at: number;
  checked_at: number | null;
  error: string | null;
  baseline_chapter_ids_json: string;
  new_chapter_ids_json: string;
  ref_json: string;
}

function hydrateSource(row: StoredSourceRow): any {
  const extra = row.extra_json ? JSON.parse(row.extra_json) : {};
  return {
    ...extra,
    id: row.id,
    script: row.script,
    url: row.url,
    hash: row.hash,
    enabled: Boolean(row.enabled),
    meta: row.meta_json ? JSON.parse(row.meta_json) : {},
    secret: row.secret || "",
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.has_update ? { update: true } : {}),
    ...(row.image_epoch !== null ? { imageEpoch: row.image_epoch } : {}),
  };
}

function hydrateComic(row: StoredComicRow): SavedComic {
  const details: OnlineComicDetails = row.details_json
    ? JSON.parse(row.details_json)
    : ({
        sourceId: row.source_id,
        comicId: row.comic_id,
        title: row.title,
        cover: row.cover,
        chapters: [],
        hasChapters: false,
        hasThumbnailLoader: false,
        favorite: Boolean(row.favorite),
      } as OnlineComicDetails);
  const result: SavedComic = {
    ref: { sourceId: row.source_id, comicId: row.comic_id },
    details,
    favorite: Boolean(row.favorite),
  };
  if (row.opened_at !== null) result.opened = row.opened_at;
  if (row.last_chapter_id !== null) result.lastChapterId = row.last_chapter_id;
  if (row.preferences_json !== null)
    result.preferences = JSON.parse(row.preferences_json);
  return result;
}

function hydrateDownload(row: StoredDownloadRow): Download {
  return {
    id: row.id,
    sourceId: row.source_id,
    comicId: row.comic_id,
    chapterId: row.chapter_id,
    title: row.title,
    comicTitle: row.comic_title,
    state: row.state,
    done: row.done,
    total: row.total,
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: row.created_at,
    directory: row.directory,
    pages: row.pages_json ? JSON.parse(row.pages_json) : [],
  };
}

function hydrateFollow(row: StoredFollowRow): FollowRecord {
  const ref: OnlineComicRef = row.ref_json
    ? JSON.parse(row.ref_json)
    : { sourceId: row.source_id, comicId: row.comic_id };
  return {
    ref,
    addedAt: row.added_at,
    ...(row.checked_at !== null ? { checkedAt: row.checked_at } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    baselineChapterIds: row.baseline_chapter_ids_json
      ? JSON.parse(row.baseline_chapter_ids_json)
      : [],
    newChapterIds: row.new_chapter_ids_json
      ? JSON.parse(row.new_chapter_ids_json)
      : [],
  };
}

export class OnlineComicStore {
  readonly unified: UnifiedDatabase;
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(target: UnifiedDatabase | string) {
    if (target instanceof UnifiedDatabase) {
      this.unified = target;
      this.ownsDb = false;
    } else {
      const isMemory = target === ":memory:";
      this.unified = openUnifiedDatabase({
        dbPath: target,
        userDataDir: isMemory ? undefined : path.dirname(target),
        autoMigrateLegacy: false,
      });
      this.ownsDb = true;
    }
    this.db = this.unified.db;
  }

  // ============================================================
  // Relational query & mutation helpers
  // ============================================================

  listLibraryComics(section: "shelf" | "history" | "downloads"): SavedComic[] {
    let rows: StoredComicRow[];
    if (section === "shelf") {
      rows = this.db
        .prepare(
          `SELECT * FROM comics
           WHERE deleted_at IS NULL AND favorite = 1
           ORDER BY COALESCE(opened_at, 0) DESC`,
        )
        .all() as unknown as StoredComicRow[];
    } else if (section === "history") {
      rows = this.db
        .prepare(
          `SELECT * FROM comics
           WHERE deleted_at IS NULL AND opened_at IS NOT NULL AND opened_at > 0
           ORDER BY opened_at DESC`,
        )
        .all() as unknown as StoredComicRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT c.* FROM comics c
           WHERE c.deleted_at IS NULL
             AND EXISTS (
               SELECT 1 FROM comic_downloads d
               WHERE d.comic_key = c.comic_key
                 AND d.deleted_at IS NULL
                 AND d.state = 'completed'
             )
           ORDER BY COALESCE(c.opened_at, 0) DESC`,
        )
        .all() as unknown as StoredComicRow[];
    }
    return rows.map(hydrateComic);
  }

  clearHistory(ref?: OnlineComicRef): void {
    const now = Date.now();
    if (ref) {
      this.db
        .prepare(
          `UPDATE comics
           SET opened_at = NULL, updated_at = ?
           WHERE comic_key = ? AND deleted_at IS NULL AND opened_at IS NOT NULL`,
        )
        .run(now, comicKey(ref));
    } else {
      this.db
        .prepare(
          `UPDATE comics
           SET opened_at = NULL, updated_at = ?
           WHERE deleted_at IS NULL AND opened_at IS NOT NULL`,
        )
        .run(now);
    }
  }

  listHubItems(list: ComicHubList): ComicHubRef[] {
    const rows = this.db
      .prepare(
        `SELECT ref_json FROM comic_hub_items
         WHERE list_name = ? AND deleted_at IS NULL
         ORDER BY added_at DESC`,
      )
      .all(list) as { ref_json: string }[];
    return rows.map((row) => JSON.parse(row.ref_json));
  }

  listFollows(): FollowRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM comic_follows
         WHERE deleted_at IS NULL
         ORDER BY added_at DESC`,
      )
      .all() as unknown as StoredFollowRow[];
    return rows.map(hydrateFollow);
  }

  listBookmarksForChapter(targetChapterKey: string): ComicBookmark[] {
    const rows = this.db
      .prepare(
        `SELECT bookmark_json FROM comic_bookmarks
         WHERE chapter_key = ? AND deleted_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(targetChapterKey) as { bookmark_json: string }[];
    return rows.map((row) => JSON.parse(row.bookmark_json));
  }

  listDownloadsByStates(
    states: Download["state"][],
    sourceId?: string,
  ): Download[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => "?").join(", ");
    const params: string[] = [...states];
    let sql = `SELECT * FROM comic_downloads WHERE deleted_at IS NULL AND state IN (${placeholders})`;
    if (sourceId !== undefined) {
      sql += " AND source_id = ?";
      params.push(sourceId);
    }
    sql += " ORDER BY created_at ASC, rowid ASC";
    const rows = this.db
      .prepare(sql)
      .all(...params) as unknown as StoredDownloadRow[];
    return rows.map(hydrateDownload);
  }

  listCompletedDownloadIdsForComic(targetComicKey: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT id FROM comic_downloads
         WHERE comic_key = ? AND state = 'completed' AND deleted_at IS NULL`,
      )
      .all(targetComicKey) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  setProgressForChapter(ref: OnlineChapterRef, progress: Progress): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO comic_progress (
          chapter_key, comic_key, source_id, comic_id, chapter_id,
          page, comic_offset, completed, progress_json, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(chapter_key) DO UPDATE SET
          comic_key = excluded.comic_key,
          source_id = excluded.source_id,
          comic_id = excluded.comic_id,
          chapter_id = excluded.chapter_id,
          page = excluded.page,
          comic_offset = excluded.comic_offset,
          completed = excluded.completed,
          progress_json = excluded.progress_json,
          updated_at = excluded.updated_at,
          deleted_at = NULL`,
      )
      .run(
        chapterKey(ref),
        comicKey(ref),
        ref.sourceId,
        ref.comicId,
        ref.chapterId,
        typeof progress.page === "number" ? progress.page : null,
        typeof progress.comicOffset === "number" ? progress.comicOffset : null,
        progress.completed ? 1 : 0,
        JSON.stringify(progress),
        now,
      );
  }

  searchComics(query: string, limit = 50): FtsSearchResult[] {
    return this.unified.search(query, { entityTypes: ["comic"], limit });
  }

  // ============================================================
  // Compatibility facade backed by unified relational tables
  // ============================================================

  get<T = any>(kind: string, id: string): T | undefined {
    if (kind === "source") {
      const row = this.db
        .prepare("SELECT * FROM comic_sources WHERE id = ? AND deleted_at IS NULL")
        .get(id) as StoredSourceRow | undefined;
      return row ? (hydrateSource(row) as T) : undefined;
    }
    if (kind === "comic") {
      const row = this.db
        .prepare("SELECT * FROM comics WHERE comic_key = ? AND deleted_at IS NULL")
        .get(id) as StoredComicRow | undefined;
      return row ? (hydrateComic(row) as T) : undefined;
    }
    if (kind === "progress") {
      const row = this.db
        .prepare(
          "SELECT progress_json FROM comic_progress WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .get(id) as { progress_json: string } | undefined;
      return row ? (JSON.parse(row.progress_json) as T) : undefined;
    }
    if (kind === "download") {
      const row = this.db
        .prepare("SELECT * FROM comic_downloads WHERE id = ? AND deleted_at IS NULL")
        .get(id) as StoredDownloadRow | undefined;
      return row ? (hydrateDownload(row) as T) : undefined;
    }
    if (kind === "downloadCover") {
      const row = this.db
        .prepare(
          "SELECT file_path FROM comic_download_covers WHERE comic_key = ? AND deleted_at IS NULL",
        )
        .get(id) as { file_path: string } | undefined;
      return row ? (row.file_path as T) : undefined;
    }
    if (kind === "favoriteId") {
      const row = this.db
        .prepare(
          "SELECT favorite_id FROM comic_favorite_ids WHERE comic_key = ? AND deleted_at IS NULL",
        )
        .get(id) as { favorite_id: string } | undefined;
      return row ? (row.favorite_id as T) : undefined;
    }
    if (kind.startsWith("hub:")) {
      const listName = kind.slice("hub:".length);
      const row = this.db
        .prepare(
          "SELECT ref_json, added_at FROM comic_hub_items WHERE list_name = ? AND item_id = ? AND deleted_at IS NULL",
        )
        .get(listName, id) as { ref_json: string; added_at: number } | undefined;
      return row
        ? ({ ref: JSON.parse(row.ref_json), addedAt: row.added_at } as T)
        : undefined;
    }
    if (kind === "follow") {
      const row = this.db
        .prepare(
          "SELECT * FROM comic_follows WHERE follow_id = ? AND deleted_at IS NULL",
        )
        .get(id) as StoredFollowRow | undefined;
      return row ? (hydrateFollow(row) as T) : undefined;
    }
    if (kind === "bookmark") {
      const row = this.db
        .prepare(
          "SELECT chapter_key, bookmark_json FROM comic_bookmarks WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id) as { chapter_key: string; bookmark_json: string } | undefined;
      return row
        ? ({
            chapterKey: row.chapter_key,
            bookmark: JSON.parse(row.bookmark_json),
          } as T)
        : undefined;
    }
    if (kind === "asset") {
      const row = this.db
        .prepare("SELECT * FROM comic_assets WHERE token = ? AND deleted_at IS NULL")
        .get(id) as any;
      if (!row) return undefined;
      const asset: Asset = {
        sourceId: row.source_id,
        comicId: row.comic_id,
        chapterId: row.chapter_id,
        url: row.url,
        index: row.page_index,
        thumbnail: Boolean(row.thumbnail),
        ...(row.preview ? { preview: true } : {}),
      };
      return asset as T;
    }
    if (kind === "preferences") {
      const row = this.db
        .prepare(
          "SELECT value_json FROM app_kv WHERE namespace = 'comic' AND key = ? AND deleted_at IS NULL",
        )
        .get(id) as { value_json: string } | undefined;
      return row ? (JSON.parse(row.value_json) as T) : undefined;
    }
    const row = this.db
      .prepare(
        "SELECT value_json FROM app_kv WHERE namespace = ? AND key = ? AND deleted_at IS NULL",
      )
      .get(`comic:${kind}`, id) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  all<T = any>(kind: string): T[] {
    if (kind === "source") {
      return (
        this.db
          .prepare(
            "SELECT * FROM comic_sources WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as unknown as StoredSourceRow[]
      ).map(hydrateSource) as T[];
    }
    if (kind === "comic") {
      return (
        this.db
          .prepare(
            "SELECT * FROM comics WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as unknown as StoredComicRow[]
      ).map(hydrateComic) as T[];
    }
    if (kind === "progress") {
      return (
        this.db
          .prepare(
            "SELECT progress_json FROM comic_progress WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as { progress_json: string }[]
      ).map((r) => JSON.parse(r.progress_json)) as T[];
    }
    if (kind === "download") {
      return (
        this.db
          .prepare(
            "SELECT * FROM comic_downloads WHERE deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
          )
          .all() as unknown as StoredDownloadRow[]
      ).map(hydrateDownload) as T[];
    }
    if (kind === "downloadCover") {
      return (
        this.db
          .prepare(
            "SELECT file_path FROM comic_download_covers WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as { file_path: string }[]
      ).map((r) => r.file_path) as T[];
    }
    if (kind === "favoriteId") {
      return (
        this.db
          .prepare(
            "SELECT favorite_id FROM comic_favorite_ids WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as { favorite_id: string }[]
      ).map((r) => r.favorite_id) as T[];
    }
    if (kind.startsWith("hub:")) {
      const listName = kind.slice("hub:".length);
      return (
        this.db
          .prepare(
            "SELECT ref_json, added_at FROM comic_hub_items WHERE list_name = ? AND deleted_at IS NULL ORDER BY added_at DESC, rowid ASC",
          )
          .all(listName) as { ref_json: string; added_at: number }[]
      ).map((r) => ({ ref: JSON.parse(r.ref_json), addedAt: r.added_at })) as T[];
    }
    if (kind === "follow") {
      return this.listFollows() as T[];
    }
    if (kind === "bookmark") {
      return (
        this.db
          .prepare(
            "SELECT chapter_key, bookmark_json FROM comic_bookmarks WHERE deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
          )
          .all() as { chapter_key: string; bookmark_json: string }[]
      ).map((r) => ({
        chapterKey: r.chapter_key,
        bookmark: JSON.parse(r.bookmark_json),
      })) as T[];
    }
    if (kind === "asset") {
      return (
        this.db
          .prepare(
            "SELECT * FROM comic_assets WHERE deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as any[]
      ).map((row) => ({
        sourceId: row.source_id,
        comicId: row.comic_id,
        chapterId: row.chapter_id,
        url: row.url,
        index: row.page_index,
        thumbnail: Boolean(row.thumbnail),
        ...(row.preview ? { preview: true } : {}),
      })) as T[];
    }
    if (kind === "preferences") {
      return (
        this.db
          .prepare(
            "SELECT value_json FROM app_kv WHERE namespace = 'comic' AND deleted_at IS NULL ORDER BY rowid ASC",
          )
          .all() as { value_json: string }[]
      ).map((r) => JSON.parse(r.value_json)) as T[];
    }
    return (
      this.db
        .prepare(
          "SELECT value_json FROM app_kv WHERE namespace = ? AND deleted_at IS NULL ORDER BY rowid ASC",
        )
        .all(`comic:${kind}`) as { value_json: string }[]
    ).map((r) => JSON.parse(r.value_json)) as T[];
  }

  set(kind: string, id: string, value: any): void {
    const now = Date.now();
    if (kind === "source") {
      const meta = value?.meta && typeof value.meta === "object" ? value.meta : {};
      const {
        id: _id,
        script,
        url,
        hash,
        enabled,
        meta: _meta,
        secret,
        error,
        update,
        imageEpoch,
        ...rest
      } = value || {};
      this.db
        .prepare(
          `INSERT INTO comic_sources (
            id, source_key, name, url, hash, script, enabled, meta_json, secret,
            error, has_update, image_epoch, extra_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            source_key = excluded.source_key,
            name = excluded.name,
            url = excluded.url,
            hash = excluded.hash,
            script = excluded.script,
            enabled = excluded.enabled,
            meta_json = excluded.meta_json,
            secret = excluded.secret,
            error = excluded.error,
            has_update = excluded.has_update,
            image_epoch = excluded.image_epoch,
            extra_json = excluded.extra_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(meta.key ?? ""),
          String(meta.name ?? ""),
          String(url ?? ""),
          String(hash ?? ""),
          String(script ?? ""),
          enabled === false ? 0 : 1,
          JSON.stringify(meta),
          String(secret ?? ""),
          typeof error === "string" ? error : null,
          update ? 1 : 0,
          typeof imageEpoch === "string" ? imageEpoch : null,
          JSON.stringify(rest),
          now,
        );
      return;
    }

    if (kind === "comic") {
      const saved = value as SavedComic;
      const ref = saved?.ref ?? { sourceId: "", comicId: "" };
      const details = saved?.details ?? ({} as OnlineComicDetails);
      const sourceId = String(ref.sourceId ?? details.sourceId ?? "");
      const comicId = String(ref.comicId ?? details.comicId ?? "");
      const title = String(details.title ?? "");
      this.db
        .prepare(
          `INSERT INTO comics (
            comic_key, source_id, comic_id, title, subtitle, cover, description,
            uploader, favorite, opened_at, last_chapter_id, details_json,
            preferences_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(comic_key) DO UPDATE SET
            source_id = excluded.source_id,
            comic_id = excluded.comic_id,
            title = excluded.title,
            subtitle = excluded.subtitle,
            cover = excluded.cover,
            description = excluded.description,
            uploader = excluded.uploader,
            favorite = excluded.favorite,
            opened_at = excluded.opened_at,
            last_chapter_id = excluded.last_chapter_id,
            details_json = excluded.details_json,
            preferences_json = excluded.preferences_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          sourceId,
          comicId,
          title,
          typeof details.subtitle === "string" ? details.subtitle : null,
          String(details.cover ?? ""),
          typeof details.description === "string" ? details.description : null,
          typeof details.uploader === "string" ? details.uploader : null,
          saved?.favorite ? 1 : 0,
          typeof saved?.opened === "number" ? saved.opened : null,
          saved?.lastChapterId != null ? String(saved.lastChapterId) : null,
          JSON.stringify(details),
          saved?.preferences !== undefined
            ? JSON.stringify(saved.preferences)
            : null,
          now,
        );
      this.unified.upsertSearchDocument({
        entityType: "comic",
        entityId: id,
        sourceId,
        title,
        subtitle: typeof details.subtitle === "string" ? details.subtitle : "",
        author: typeof details.uploader === "string" ? details.uploader : "",
        tags: flattenComicTags(details.tags),
        description:
          typeof details.description === "string" ? details.description : "",
        updatedAt: now,
      });
      return;
    }

    if (kind === "progress") {
      this.db
        .prepare(
          `INSERT INTO comic_progress (
            chapter_key, page, comic_offset, completed, progress_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(chapter_key) DO UPDATE SET
            page = excluded.page,
            comic_offset = excluded.comic_offset,
            completed = excluded.completed,
            progress_json = excluded.progress_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          typeof value?.page === "number" ? value.page : null,
          typeof value?.comicOffset === "number" ? value.comicOffset : null,
          value?.completed ? 1 : 0,
          JSON.stringify(value),
          now,
        );
      return;
    }

    if (kind === "download") {
      const task = value as Download;
      const sourceId = String(task.sourceId ?? "");
      const comicId = String(task.comicId ?? "");
      const cKey = comicKey({ sourceId, comicId });
      this.db
        .prepare(
          `INSERT INTO comic_downloads (
            id, comic_key, source_id, comic_id, chapter_id, title, comic_title,
            state, done, total, error, directory, pages_json, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            comic_key = excluded.comic_key,
            source_id = excluded.source_id,
            comic_id = excluded.comic_id,
            chapter_id = excluded.chapter_id,
            title = excluded.title,
            comic_title = excluded.comic_title,
            state = excluded.state,
            done = excluded.done,
            total = excluded.total,
            error = excluded.error,
            directory = excluded.directory,
            pages_json = excluded.pages_json,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          cKey,
          sourceId,
          comicId,
          task.chapterId != null ? String(task.chapterId) : null,
          String(task.title ?? ""),
          String(task.comicTitle ?? ""),
          String(task.state ?? "paused"),
          Number(task.done ?? 0),
          Number(task.total ?? 0),
          typeof task.error === "string" ? task.error : null,
          String(task.directory ?? ""),
          JSON.stringify(Array.isArray(task.pages) ? task.pages : []),
          Number(task.createdAt ?? now),
          now,
        );
      return;
    }

    if (kind === "downloadCover") {
      this.db
        .prepare(
          `INSERT INTO comic_download_covers (comic_key, file_path, updated_at, deleted_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(comic_key) DO UPDATE SET
             file_path = excluded.file_path,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
        )
        .run(id, String(value ?? ""), now);
      return;
    }

    if (kind === "favoriteId") {
      this.db
        .prepare(
          `INSERT INTO comic_favorite_ids (comic_key, favorite_id, updated_at, deleted_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT(comic_key) DO UPDATE SET
             favorite_id = excluded.favorite_id,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
        )
        .run(id, String(value ?? ""), now);
      return;
    }

    if (kind.startsWith("hub:")) {
      const listName = kind.slice("hub:".length);
      const record = value as HubRecord;
      const ref = record.ref as any;
      this.db
        .prepare(
          `INSERT INTO comic_hub_items (
            list_name, item_id, ref_kind, source_id, comic_id, media_id,
            added_at, ref_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(list_name, item_id) DO UPDATE SET
            ref_kind = excluded.ref_kind,
            source_id = excluded.source_id,
            comic_id = excluded.comic_id,
            media_id = excluded.media_id,
            added_at = excluded.added_at,
            ref_json = excluded.ref_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          listName,
          id,
          String(ref?.kind ?? "online"),
          typeof ref?.sourceId === "string" ? ref.sourceId : null,
          typeof ref?.comicId === "string" ? ref.comicId : null,
          typeof ref?.mediaId === "string" ? ref.mediaId : null,
          Number(record.addedAt ?? now),
          JSON.stringify(ref),
          now,
        );
      return;
    }

    if (kind === "follow") {
      const follow = value as FollowRecord;
      const ref = follow.ref ?? { sourceId: "", comicId: "" };
      this.db
        .prepare(
          `INSERT INTO comic_follows (
            follow_id, source_id, comic_id, added_at, checked_at, error,
            baseline_chapter_ids_json, new_chapter_ids_json, ref_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(follow_id) DO UPDATE SET
            source_id = excluded.source_id,
            comic_id = excluded.comic_id,
            added_at = excluded.added_at,
            checked_at = excluded.checked_at,
            error = excluded.error,
            baseline_chapter_ids_json = excluded.baseline_chapter_ids_json,
            new_chapter_ids_json = excluded.new_chapter_ids_json,
            ref_json = excluded.ref_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(ref.sourceId ?? ""),
          String(ref.comicId ?? ""),
          Number(follow.addedAt ?? now),
          typeof follow.checkedAt === "number" ? follow.checkedAt : null,
          typeof follow.error === "string" ? follow.error : null,
          JSON.stringify(
            Array.isArray(follow.baselineChapterIds)
              ? follow.baselineChapterIds
              : [],
          ),
          JSON.stringify(
            Array.isArray(follow.newChapterIds) ? follow.newChapterIds : [],
          ),
          JSON.stringify(ref),
          now,
        );
      return;
    }

    if (kind === "bookmark") {
      const bookmark = value?.bookmark ?? value;
      this.db
        .prepare(
          `INSERT INTO comic_bookmarks (
            id, chapter_key, page, offset, bookmark_json, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            chapter_key = excluded.chapter_key,
            page = excluded.page,
            offset = excluded.offset,
            bookmark_json = excluded.bookmark_json,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(value?.chapterKey ?? ""),
          Number(bookmark?.page ?? 0),
          Number(bookmark?.offset ?? 0),
          JSON.stringify(bookmark),
          Number(bookmark?.createdAt ?? now),
          now,
        );
      return;
    }

    if (kind === "asset") {
      const asset = value as Asset;
      this.db
        .prepare(
          `INSERT INTO comic_assets (
            token, source_id, comic_id, chapter_id, url, page_index, thumbnail, preview, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(token) DO UPDATE SET
            source_id = excluded.source_id,
            comic_id = excluded.comic_id,
            chapter_id = excluded.chapter_id,
            url = excluded.url,
            page_index = excluded.page_index,
            thumbnail = excluded.thumbnail,
            preview = excluded.preview,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(asset.sourceId ?? ""),
          String(asset.comicId ?? ""),
          asset.chapterId != null ? String(asset.chapterId) : null,
          String(asset.url ?? ""),
          Number(asset.index ?? 0),
          asset.thumbnail ? 1 : 0,
          asset.preview ? 1 : 0,
          now,
        );
      return;
    }

    const namespace = kind === "preferences" ? "comic" : `comic:${kind}`;
    this.db
      .prepare(
        `INSERT INTO app_kv (namespace, key, value_json, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      )
      .run(namespace, id, JSON.stringify(value), now);
  }

  delete(kind: string, id: string): void {
    const now = Date.now();
    if (kind === "source") {
      this.db
        .prepare(
          "UPDATE comic_sources SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "comic") {
      this.db
        .prepare(
          "UPDATE comics SET deleted_at = ?, updated_at = ? WHERE comic_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      this.unified.deleteSearchDocument("comic", id, now);
      return;
    }
    if (kind === "progress") {
      this.db
        .prepare(
          "UPDATE comic_progress SET deleted_at = ?, updated_at = ? WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "download") {
      this.db
        .prepare(
          "UPDATE comic_downloads SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "downloadCover") {
      this.db
        .prepare(
          "UPDATE comic_download_covers SET deleted_at = ?, updated_at = ? WHERE comic_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "favoriteId") {
      this.db
        .prepare(
          "UPDATE comic_favorite_ids SET deleted_at = ?, updated_at = ? WHERE comic_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind.startsWith("hub:")) {
      const listName = kind.slice("hub:".length);
      this.db
        .prepare(
          "UPDATE comic_hub_items SET deleted_at = ?, updated_at = ? WHERE list_name = ? AND item_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, listName, id);
      return;
    }
    if (kind === "follow") {
      this.db
        .prepare(
          "UPDATE comic_follows SET deleted_at = ?, updated_at = ? WHERE follow_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "bookmark") {
      this.db
        .prepare(
          "UPDATE comic_bookmarks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "asset") {
      this.db
        .prepare(
          "UPDATE comic_assets SET deleted_at = ?, updated_at = ? WHERE token = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    const namespace = kind === "preferences" ? "comic" : `comic:${kind}`;
    this.db
      .prepare(
        "UPDATE app_kv SET deleted_at = ?, updated_at = ? WHERE namespace = ? AND key = ? AND deleted_at IS NULL",
      )
      .run(now, now, namespace, id);
  }

  close(): void {
    if (this.ownsDb) {
      this.unified.close();
    }
  }
}
