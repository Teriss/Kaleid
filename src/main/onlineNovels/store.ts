import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  NovelBookmark,
  NovelExportQuote,
  NovelHubList,
  OnlineNovel,
  OnlineNovelChapterRef,
  OnlineNovelRef,
} from "../../shared/onlineNovels";
import {
  UnifiedDatabase,
  openUnifiedDatabase,
  type FtsSearchResult,
} from "../db";
import {
  bookKey,
  chapterKey,
  type BundleRecord,
  type ProgressRecord,
  type SavedNovel,
  type SavedSource,
  type SavedTask,
  type SourceSettings,
} from "./types";

interface StoredNovelSourceRow {
  id: string;
  name: string;
  url: string;
  hash: string;
  script: string;
  has_script: number;
  has_settings: number;
  enabled: number;
  meta_json: string;
  settings_json: string;
  script_settings_json: string;
  runtime_data_json: string;
  error: string | null;
}

interface StoredNovelDownloadRow {
  id: string;
  book_key: string;
  source_id: string;
  novel_id: string;
  chapter_id: string;
  title: string;
  novel_title: string;
  state: SavedTask["state"];
  size: number | null;
  error: string | null;
  retry_at: number | null;
  retry_count: number | null;
  directory: string;
  bundle_json: string | null;
  created_at: number;
}

interface StoredNovelBookmarkRow {
  id: string;
  book_key: string;
  source_id: string;
  novel_id: string;
  chapter_id: string;
  title: string;
  progress_json: string;
  created_at: number;
}

const COLLECTION_KINDS = new Set(["shelf", "readLater", "following", "history"]);

function hydrateSavedSource(row: StoredNovelSourceRow): SavedSource {
  return {
    id: row.id,
    script: row.script,
    url: row.url,
    hash: row.hash,
    meta: row.meta_json ? JSON.parse(row.meta_json) : {},
    settings: row.script_settings_json
      ? JSON.parse(row.script_settings_json)
      : { enabled: Boolean(row.enabled) },
    ...(row.error !== null ? { error: row.error } : {}),
  };
}

function hydrateNovelDownload(row: StoredNovelDownloadRow): SavedTask {
  return {
    id: row.id,
    sourceId: row.source_id,
    novelId: row.novel_id,
    chapterId: row.chapter_id,
    title: row.title,
    novelTitle: row.novel_title,
    state: row.state,
    createdAt: row.created_at,
    ...(row.size !== null ? { size: row.size } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.retry_at !== null ? { retryAt: row.retry_at } : {}),
    ...(row.retry_count !== null ? { retryCount: row.retry_count } : {}),
    directory: row.directory,
    ...(row.bundle_json ? { bundle: JSON.parse(row.bundle_json) } : {}),
  };
}

function hydrateNovelBookmark(row: StoredNovelBookmarkRow): NovelBookmark {
  return {
    id: row.id,
    sourceId: row.source_id,
    novelId: row.novel_id,
    chapterId: row.chapter_id,
    title: row.title,
    progress: row.progress_json ? JSON.parse(row.progress_json) : {},
    createdAt: row.created_at,
  };
}

export class NovelStore {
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

  listLibraryNovels(
    section: NovelHubList | "history" | "downloads",
  ): (OnlineNovel & { favorite: boolean })[] {
    let rows: {
      summary_json: string | null;
      details_json: string | null;
      opened_at: number | null;
      is_favorite: number;
    }[];

    if (section === "downloads") {
      rows = this.db
        .prepare(
          `SELECT
             n.summary_json,
             n.details_json,
             n.opened_at,
             EXISTS(
               SELECT 1 FROM novel_collections s
               WHERE s.list_name = 'shelf' AND s.book_key = n.book_key AND s.deleted_at IS NULL
             ) AS is_favorite
           FROM (
             SELECT book_key, MAX(created_at) AS latest_dl
             FROM novel_downloads
             WHERE deleted_at IS NULL AND state = 'completed'
             GROUP BY book_key
           ) d
           INNER JOIN novels n ON n.book_key = d.book_key AND n.deleted_at IS NULL
           ORDER BY d.latest_dl DESC`,
        )
        .all() as any[];
    } else if (section === "history") {
      rows = this.db
        .prepare(
          `SELECT
             n.summary_json,
             n.details_json,
             n.opened_at,
             EXISTS(
               SELECT 1 FROM novel_collections s
               WHERE s.list_name = 'shelf' AND s.book_key = n.book_key AND s.deleted_at IS NULL
             ) AS is_favorite
           FROM novel_collections c
           INNER JOIN novels n ON n.book_key = c.book_key AND n.deleted_at IS NULL
           WHERE c.list_name = 'history' AND c.deleted_at IS NULL
           ORDER BY COALESCE(n.opened_at, 0) DESC, c.added_at DESC`,
        )
        .all() as any[];
    } else {
      rows = this.db
        .prepare(
          `SELECT
             n.summary_json,
             n.details_json,
             n.opened_at,
             EXISTS(
               SELECT 1 FROM novel_collections s
               WHERE s.list_name = 'shelf' AND s.book_key = n.book_key AND s.deleted_at IS NULL
             ) AS is_favorite
           FROM novel_collections c
           INNER JOIN novels n ON n.book_key = c.book_key AND n.deleted_at IS NULL
           WHERE c.list_name = ? AND c.deleted_at IS NULL
           ORDER BY c.added_at DESC, c.rowid DESC`,
        )
        .all(section) as any[];
    }

    const result: (OnlineNovel & { favorite: boolean })[] = [];
    for (const row of rows) {
      const raw = row.summary_json || row.details_json;
      if (!raw) continue;
      const novel = JSON.parse(raw) as OnlineNovel;
      if (row.opened_at !== null && novel.openedAt === undefined) {
        novel.openedAt = row.opened_at;
      }
      result.push({ ...novel, favorite: Boolean(row.is_favorite) });
    }
    return result;
  }

  clearHistory(ref?: OnlineNovelRef): void {
    const now = Date.now();
    this.unified.transaction(() => {
      if (ref) {
        const key = bookKey(ref);
        this.db
          .prepare(
            "UPDATE novel_collections SET deleted_at = ?, updated_at = ? WHERE list_name = 'history' AND book_key = ? AND deleted_at IS NULL",
          )
          .run(now, now, key);
        const saved = this.get<SavedNovel>("book", key);
        if (saved?.openedAt) {
          delete saved.openedAt;
          this.set("book", key, saved);
        } else {
          this.db
            .prepare(
              "UPDATE novels SET opened_at = NULL, updated_at = ? WHERE book_key = ? AND deleted_at IS NULL",
            )
            .run(now, key);
        }
      } else {
        const keys = this.db
          .prepare(
            "SELECT book_key FROM novel_collections WHERE list_name = 'history' AND deleted_at IS NULL",
          )
          .all() as { book_key: string }[];
        this.db
          .prepare(
            "UPDATE novel_collections SET deleted_at = ?, updated_at = ? WHERE list_name = 'history' AND deleted_at IS NULL",
          )
          .run(now, now);
        for (const { book_key: key } of keys) {
          const saved = this.get<SavedNovel>("book", key);
          if (saved?.openedAt) {
            delete saved.openedAt;
            this.set("book", key, saved);
          }
        }
        this.db
          .prepare(
            "UPDATE novels SET opened_at = NULL, updated_at = ? WHERE deleted_at IS NULL AND opened_at IS NOT NULL",
          )
          .run(now);
      }
    });
  }

  listBookmarksForBook(targetBookKey: string): NovelBookmark[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM novel_bookmarks
         WHERE book_key = ? AND deleted_at IS NULL
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(targetBookKey) as unknown as StoredNovelBookmarkRow[];
    return rows.map(hydrateNovelBookmark);
  }

  listCompletedDownloadIdsForBook(targetBookKey: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT id FROM novel_downloads
         WHERE book_key = ? AND state = 'completed' AND deleted_at IS NULL`,
      )
      .all(targetBookKey) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  listDownloadsByStates(
    states: SavedTask["state"][],
    sourceId?: string,
    ascending = false,
  ): SavedTask[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => "?").join(", ");
    const params: string[] = [...states];
    let sql = `SELECT * FROM novel_downloads WHERE deleted_at IS NULL AND state IN (${placeholders})`;
    if (sourceId !== undefined) {
      sql += " AND source_id = ?";
      params.push(sourceId);
    }
    sql += ascending
      ? " ORDER BY created_at ASC, rowid ASC"
      : " ORDER BY created_at DESC, rowid DESC";
    const rows = this.db
      .prepare(sql)
      .all(...params) as unknown as StoredNovelDownloadRow[];
    return rows.map(hydrateNovelDownload);
  }

  deleteExpiredQuotes(now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE novel_export_quotes
         SET deleted_at = ?, updated_at = ?
         WHERE deleted_at IS NULL AND expires_at < ?`,
      )
      .run(now, now, now);
  }

  setProgressForChapter(
    ref: OnlineNovelChapterRef,
    record: ProgressRecord,
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO novel_progress (
          chapter_key, book_key, source_id, novel_id, chapter_id,
          completed, version, progress_json, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(chapter_key) DO UPDATE SET
          book_key = excluded.book_key,
          source_id = excluded.source_id,
          novel_id = excluded.novel_id,
          chapter_id = excluded.chapter_id,
          completed = excluded.completed,
          version = excluded.version,
          progress_json = excluded.progress_json,
          updated_at = excluded.updated_at,
          deleted_at = NULL`,
      )
      .run(
        chapterKey(ref),
        bookKey(ref),
        ref.sourceId,
        ref.novelId,
        ref.chapterId,
        record.progress?.completed ? 1 : 0,
        typeof record.version === "number" ? record.version : null,
        JSON.stringify(record),
        now,
      );
  }

  searchNovels(query: string, limit = 50): FtsSearchResult[] {
    return this.unified.search(query, { entityTypes: ["novel"], limit });
  }

  // ============================================================
  // Compatibility facade backed by unified relational tables
  // ============================================================

  get<T>(kind: string, id: string): T | undefined {
    if (kind === "source-script") {
      const row = this.db
        .prepare(
          "SELECT * FROM novel_sources WHERE id = ? AND has_script = 1 AND deleted_at IS NULL",
        )
        .get(id) as StoredNovelSourceRow | undefined;
      return row ? (hydrateSavedSource(row) as T) : undefined;
    }
    if (kind === "source") {
      const row = this.db
        .prepare(
          "SELECT settings_json FROM novel_sources WHERE id = ? AND has_settings = 1 AND deleted_at IS NULL",
        )
        .get(id) as { settings_json: string } | undefined;
      return row ? (JSON.parse(row.settings_json) as T) : undefined;
    }
    if (kind === "source-data") {
      const row = this.db
        .prepare(
          "SELECT runtime_data_json FROM novel_sources WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id) as { runtime_data_json: string } | undefined;
      return row ? (JSON.parse(row.runtime_data_json) as T) : undefined;
    }
    if (kind === "book") {
      const row = this.db
        .prepare(
          "SELECT details_json FROM novels WHERE book_key = ? AND has_details = 1 AND details_json IS NOT NULL AND deleted_at IS NULL",
        )
        .get(id) as { details_json: string } | undefined;
      return row ? (JSON.parse(row.details_json) as T) : undefined;
    }
    if (kind === "summary") {
      const row = this.db
        .prepare(
          "SELECT summary_json FROM novels WHERE book_key = ? AND summary_json IS NOT NULL AND deleted_at IS NULL",
        )
        .get(id) as { summary_json: string } | undefined;
      return row ? (JSON.parse(row.summary_json) as T) : undefined;
    }
    if (COLLECTION_KINDS.has(kind)) {
      const row = this.db
        .prepare(
          "SELECT payload_json FROM novel_collections WHERE list_name = ? AND book_key = ? AND deleted_at IS NULL",
        )
        .get(kind, id) as { payload_json: string } | undefined;
      return row ? (JSON.parse(row.payload_json) as T) : undefined;
    }
    if (kind === "progress") {
      const row = this.db
        .prepare(
          "SELECT progress_json FROM novel_progress WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .get(id) as { progress_json: string } | undefined;
      return row ? (JSON.parse(row.progress_json) as T) : undefined;
    }
    if (kind === "bookmark") {
      const row = this.db
        .prepare(
          "SELECT * FROM novel_bookmarks WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id) as StoredNovelBookmarkRow | undefined;
      return row ? (hydrateNovelBookmark(row) as T) : undefined;
    }
    if (kind === "download") {
      const row = this.db
        .prepare(
          "SELECT * FROM novel_downloads WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id) as StoredNovelDownloadRow | undefined;
      return row ? (hydrateNovelDownload(row) as T) : undefined;
    }
    if (kind === "cache") {
      const row = this.db
        .prepare(
          "SELECT file_path, hash, version, required_font, size FROM novel_chapter_cache WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .get(id) as any;
      if (!row) return undefined;
      const bundle: BundleRecord = {
        file: row.file_path,
        hash: row.hash,
        version: row.version,
        requiredFont: Boolean(row.required_font),
        size: row.size,
      };
      return bundle as T;
    }
    if (kind === "cover") {
      const row = this.db
        .prepare(
          "SELECT source_id, url FROM novel_covers WHERE cover_id = ? AND deleted_at IS NULL",
        )
        .get(id) as { source_id: string; url: string } | undefined;
      return row ? ({ sourceId: row.source_id, url: row.url } as T) : undefined;
    }
    if (kind === "quote") {
      const row = this.db
        .prepare(
          "SELECT * FROM novel_export_quotes WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id) as any;
      if (!row) return undefined;
      const quote: NovelExportQuote = {
        id: row.id,
        sourceId: row.source_id,
        novelId: row.novel_id,
        title: row.title,
        cost: row.cost,
        expiresAt: row.expires_at,
      };
      return quote as T;
    }
    const namespace = kind === "setting" ? "novel" : `novel:${kind}`;
    const row = this.db
      .prepare(
        "SELECT value_json FROM app_kv WHERE namespace = ? AND key = ? AND deleted_at IS NULL",
      )
      .get(namespace, id) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  all<T>(kind: string): T[] {
    if (kind === "source-script") {
      return (
        this.db
          .prepare(
            "SELECT * FROM novel_sources WHERE has_script = 1 AND deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as unknown as StoredNovelSourceRow[]
      ).map(hydrateSavedSource) as T[];
    }
    if (kind === "source") {
      return (
        this.db
          .prepare(
            "SELECT settings_json FROM novel_sources WHERE has_settings = 1 AND deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { settings_json: string }[]
      ).map((r) => JSON.parse(r.settings_json)) as T[];
    }
    if (kind === "source-data") {
      return (
        this.db
          .prepare(
            "SELECT runtime_data_json FROM novel_sources WHERE deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { runtime_data_json: string }[]
      ).map((r) => JSON.parse(r.runtime_data_json)) as T[];
    }
    if (kind === "book") {
      return (
        this.db
          .prepare(
            "SELECT details_json FROM novels WHERE has_details = 1 AND details_json IS NOT NULL AND deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { details_json: string }[]
      ).map((r) => JSON.parse(r.details_json)) as T[];
    }
    if (kind === "summary") {
      return (
        this.db
          .prepare(
            "SELECT summary_json FROM novels WHERE summary_json IS NOT NULL AND deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { summary_json: string }[]
      ).map((r) => JSON.parse(r.summary_json)) as T[];
    }
    if (COLLECTION_KINDS.has(kind)) {
      return (
        this.db
          .prepare(
            "SELECT payload_json FROM novel_collections WHERE list_name = ? AND deleted_at IS NULL ORDER BY added_at DESC, rowid DESC",
          )
          .all(kind) as { payload_json: string }[]
      ).map((r) => JSON.parse(r.payload_json)) as T[];
    }
    if (kind === "progress") {
      return (
        this.db
          .prepare(
            "SELECT progress_json FROM novel_progress WHERE deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { progress_json: string }[]
      ).map((r) => JSON.parse(r.progress_json)) as T[];
    }
    if (kind === "bookmark") {
      return (
        this.db
          .prepare(
            "SELECT * FROM novel_bookmarks WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC",
          )
          .all() as unknown as StoredNovelBookmarkRow[]
      ).map(hydrateNovelBookmark) as T[];
    }
    if (kind === "download") {
      return (
        this.db
          .prepare(
            "SELECT * FROM novel_downloads WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC",
          )
          .all() as unknown as StoredNovelDownloadRow[]
      ).map(hydrateNovelDownload) as T[];
    }
    if (kind === "cache") {
      return (
        this.db
          .prepare(
            "SELECT file_path, hash, version, required_font, size FROM novel_chapter_cache WHERE deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as any[]
      ).map((row) => ({
        file: row.file_path,
        hash: row.hash,
        version: row.version,
        requiredFont: Boolean(row.required_font),
        size: row.size,
      })) as T[];
    }
    if (kind === "cover") {
      return (
        this.db
          .prepare(
            "SELECT source_id, url FROM novel_covers WHERE deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as { source_id: string; url: string }[]
      ).map((r) => ({ sourceId: r.source_id, url: r.url })) as T[];
    }
    if (kind === "quote") {
      return (
        this.db
          .prepare(
            "SELECT * FROM novel_export_quotes WHERE deleted_at IS NULL ORDER BY rowid DESC",
          )
          .all() as any[]
      ).map((row) => ({
        id: row.id,
        sourceId: row.source_id,
        novelId: row.novel_id,
        title: row.title,
        cost: row.cost,
        expiresAt: row.expires_at,
      })) as T[];
    }
    const namespace = kind === "setting" ? "novel" : `novel:${kind}`;
    return (
      this.db
        .prepare(
          "SELECT value_json FROM app_kv WHERE namespace = ? AND deleted_at IS NULL ORDER BY rowid DESC",
        )
        .all(namespace) as { value_json: string }[]
    ).map((r) => JSON.parse(r.value_json)) as T[];
  }

  set(kind: string, id: string, value: unknown): void {
    const now = Date.now();
    const val = value as any;

    if (kind === "source-script") {
      const src = val as SavedSource;
      const meta = src?.meta ?? ({} as any);
      this.db
        .prepare(
          `INSERT INTO novel_sources (
            id, name, url, hash, script, has_script, has_settings, enabled,
            meta_json, settings_json, script_settings_json, runtime_data_json,
            error, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, '{}', ?, '{}', ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            url = excluded.url,
            hash = excluded.hash,
            script = excluded.script,
            has_script = 1,
            has_settings = CASE WHEN novel_sources.deleted_at IS NOT NULL THEN 0 ELSE novel_sources.has_settings END,
            enabled = CASE WHEN novel_sources.deleted_at IS NOT NULL THEN excluded.enabled ELSE novel_sources.enabled END,
            meta_json = excluded.meta_json,
            settings_json = CASE WHEN novel_sources.deleted_at IS NOT NULL THEN '{}' ELSE novel_sources.settings_json END,
            script_settings_json = excluded.script_settings_json,
            runtime_data_json = CASE WHEN novel_sources.deleted_at IS NOT NULL THEN '{}' ELSE novel_sources.runtime_data_json END,
            error = excluded.error,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(meta.name ?? ""),
          String(src?.url ?? meta.url ?? ""),
          String(src?.hash ?? ""),
          String(src?.script ?? ""),
          src?.settings?.enabled === false ? 0 : 1,
          JSON.stringify(meta),
          JSON.stringify(src?.settings ?? { enabled: true }),
          typeof src?.error === "string" ? src.error : null,
          now,
        );
      return;
    }

    if (kind === "source") {
      const settings = (val ?? {}) as SourceSettings;
      this.db
        .prepare(
          `INSERT INTO novel_sources (
            id, name, url, hash, script, has_script, has_settings, enabled,
            meta_json, settings_json, script_settings_json, runtime_data_json,
            error, updated_at, deleted_at
          ) VALUES (?, '', '', '', '', 0, 1, ?, '{}', ?, '{}', '{}', NULL, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            has_settings = 1,
            enabled = excluded.enabled,
            settings_json = excluded.settings_json,
            runtime_data_json = CASE WHEN novel_sources.deleted_at IS NOT NULL THEN '{}' ELSE novel_sources.runtime_data_json END,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          settings.enabled === false ? 0 : 1,
          JSON.stringify(settings),
          now,
        );
      return;
    }

    if (kind === "source-data") {
      this.db
        .prepare(
          `INSERT INTO novel_sources (
            id, name, url, hash, script, has_script, has_settings, enabled,
            meta_json, settings_json, script_settings_json, runtime_data_json,
            error, updated_at, deleted_at
          ) VALUES (?, '', '', '', '', 0, 0, 1, '{}', '{}', '{}', ?, NULL, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            runtime_data_json = excluded.runtime_data_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(id, JSON.stringify(val ?? {}), now);
      return;
    }

    if (kind === "book") {
      const book = val as SavedNovel;
      const sourceId = String(book?.sourceId ?? "");
      const novelId = String(book?.novelId ?? "");
      const title = String(book?.title ?? "");
      const author = typeof book?.author === "string" ? book.author : null;
      const cover = typeof book?.cover === "string" ? book.cover : null;
      const description =
        typeof book?.description === "string" ? book.description : null;
      this.db
        .prepare(
          `INSERT INTO novels (
            book_key, source_id, novel_id, title, author, cover, description,
            remote_updated_at, opened_at, last_chapter_id, has_details,
            summary_json, details_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL)
          ON CONFLICT(book_key) DO UPDATE SET
            source_id = excluded.source_id,
            novel_id = excluded.novel_id,
            title = excluded.title,
            author = excluded.author,
            cover = excluded.cover,
            description = excluded.description,
            remote_updated_at = excluded.remote_updated_at,
            opened_at = excluded.opened_at,
            last_chapter_id = excluded.last_chapter_id,
            has_details = 1,
            details_json = excluded.details_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          sourceId,
          novelId,
          title,
          author,
          cover,
          description,
          typeof book?.updatedAt === "string" ? book.updatedAt : null,
          typeof book?.openedAt === "number" ? book.openedAt : null,
          typeof book?.lastChapterId === "string" ? book.lastChapterId : null,
          JSON.stringify(book),
          now,
        );
      this.unified.upsertSearchDocument({
        entityType: "novel",
        entityId: id,
        sourceId,
        title,
        author: author ?? "",
        description: description ?? "",
        updatedAt: now,
      });
      return;
    }

    if (kind === "summary") {
      const summary = val as OnlineNovel;
      const sourceId = String(summary?.sourceId ?? "");
      const novelId = String(summary?.novelId ?? "");
      const title = String(summary?.title ?? "");
      const author = typeof summary?.author === "string" ? summary.author : null;
      const cover = typeof summary?.cover === "string" ? summary.cover : null;
      const description =
        typeof summary?.description === "string" ? summary.description : null;
      this.db
        .prepare(
          `INSERT INTO novels (
            book_key, source_id, novel_id, title, author, cover, description,
            remote_updated_at, opened_at, last_chapter_id, has_details,
            summary_json, details_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL, ?, NULL)
          ON CONFLICT(book_key) DO UPDATE SET
            source_id = CASE WHEN novels.source_id = '' THEN excluded.source_id ELSE novels.source_id END,
            novel_id = CASE WHEN novels.novel_id = '' THEN excluded.novel_id ELSE novels.novel_id END,
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE novels.title END,
            author = COALESCE(excluded.author, novels.author),
            cover = COALESCE(excluded.cover, novels.cover),
            description = COALESCE(excluded.description, novels.description),
            remote_updated_at = COALESCE(excluded.remote_updated_at, novels.remote_updated_at),
            summary_json = excluded.summary_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          sourceId,
          novelId,
          title,
          author,
          cover,
          description,
          typeof summary?.updatedAt === "string" ? summary.updatedAt : null,
          typeof summary?.openedAt === "number" ? summary.openedAt : null,
          JSON.stringify(summary),
          now,
        );
      this.unified.upsertSearchDocument({
        entityType: "novel",
        entityId: id,
        sourceId,
        title,
        author: author ?? "",
        description: description ?? "",
        updatedAt: now,
      });
      return;
    }

    if (COLLECTION_KINDS.has(kind)) {
      this.db
        .prepare(
          `INSERT INTO novel_collections (
            list_name, book_key, source_id, novel_id, payload_json,
            baseline_json, new_chapter_ids_json, checked_at, error,
            added_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(list_name, book_key) DO UPDATE SET
            source_id = excluded.source_id,
            novel_id = excluded.novel_id,
            payload_json = excluded.payload_json,
            baseline_json = excluded.baseline_json,
            new_chapter_ids_json = excluded.new_chapter_ids_json,
            checked_at = excluded.checked_at,
            error = excluded.error,
            added_at = CASE WHEN novel_collections.deleted_at IS NOT NULL THEN excluded.added_at ELSE novel_collections.added_at END,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          kind,
          id,
          String(val?.sourceId ?? ""),
          String(val?.novelId ?? ""),
          JSON.stringify(val),
          Array.isArray(val?.baseline) ? JSON.stringify(val.baseline) : null,
          Array.isArray(val?.newChapterIds)
            ? JSON.stringify(val.newChapterIds)
            : null,
          typeof val?.checkedAt === "number" ? val.checkedAt : null,
          typeof val?.error === "string" ? val.error : null,
          now,
          now,
        );
      return;
    }

    if (kind === "progress") {
      const inner =
        val?.progress && typeof val.progress === "object" ? val.progress : val;
      this.db
        .prepare(
          `INSERT INTO novel_progress (
            chapter_key, completed, version, progress_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT(chapter_key) DO UPDATE SET
            completed = excluded.completed,
            version = excluded.version,
            progress_json = excluded.progress_json,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          inner?.completed ? 1 : 0,
          typeof val?.version === "number" ? val.version : null,
          JSON.stringify(val),
          now,
        );
      return;
    }

    if (kind === "bookmark") {
      const bm = val as NovelBookmark;
      const sourceId = String(bm?.sourceId ?? "");
      const novelId = String(bm?.novelId ?? "");
      const bKey = sourceId && novelId ? bookKey({ sourceId, novelId }) : "";
      this.db
        .prepare(
          `INSERT INTO novel_bookmarks (
            id, book_key, source_id, novel_id, chapter_id, title,
            progress_json, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            book_key = excluded.book_key,
            source_id = excluded.source_id,
            novel_id = excluded.novel_id,
            chapter_id = excluded.chapter_id,
            title = excluded.title,
            progress_json = excluded.progress_json,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          bKey,
          sourceId,
          novelId,
          String(bm?.chapterId ?? ""),
          String(bm?.title ?? ""),
          JSON.stringify(bm?.progress ?? {}),
          Number(bm?.createdAt ?? now),
          now,
        );
      return;
    }

    if (kind === "download") {
      const task = val as SavedTask;
      const sourceId = String(task.sourceId ?? "");
      const novelId = String(task.novelId ?? "");
      const bKey = bookKey({ sourceId, novelId });
      this.db
        .prepare(
          `INSERT INTO novel_downloads (
            id, book_key, source_id, novel_id, chapter_id, title, novel_title,
            state, size, error, retry_at, retry_count, directory, bundle_json,
            created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            book_key = excluded.book_key,
            source_id = excluded.source_id,
            novel_id = excluded.novel_id,
            chapter_id = excluded.chapter_id,
            title = excluded.title,
            novel_title = excluded.novel_title,
            state = excluded.state,
            size = excluded.size,
            error = excluded.error,
            retry_at = excluded.retry_at,
            retry_count = excluded.retry_count,
            directory = excluded.directory,
            bundle_json = excluded.bundle_json,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          bKey,
          sourceId,
          novelId,
          String(task.chapterId ?? ""),
          String(task.title ?? ""),
          String(task.novelTitle ?? ""),
          String(task.state ?? "paused"),
          typeof task.size === "number" ? task.size : null,
          typeof task.error === "string" ? task.error : null,
          typeof task.retryAt === "number" ? task.retryAt : null,
          typeof task.retryCount === "number" ? task.retryCount : null,
          String(task.directory ?? ""),
          task.bundle ? JSON.stringify(task.bundle) : null,
          Number(task.createdAt ?? now),
          now,
        );
      return;
    }

    if (kind === "cache") {
      const rec = val as BundleRecord;
      this.db
        .prepare(
          `INSERT INTO novel_chapter_cache (
            chapter_key, file_path, hash, version, required_font, size, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(chapter_key) DO UPDATE SET
            file_path = excluded.file_path,
            hash = excluded.hash,
            version = excluded.version,
            required_font = excluded.required_font,
            size = excluded.size,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(rec.file ?? ""),
          String(rec.hash ?? ""),
          Number(rec.version ?? 0),
          rec.requiredFont ? 1 : 0,
          Number(rec.size ?? 0),
          now,
        );
      return;
    }

    if (kind === "cover") {
      this.db
        .prepare(
          `INSERT INTO novel_covers (cover_id, source_id, url, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(cover_id) DO UPDATE SET
             source_id = excluded.source_id,
             url = excluded.url,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
        )
        .run(id, String(val?.sourceId ?? ""), String(val?.url ?? ""), now);
      return;
    }

    if (kind === "quote") {
      const quote = val as NovelExportQuote;
      this.db
        .prepare(
          `INSERT INTO novel_export_quotes (
            id, source_id, novel_id, title, cost, expires_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            source_id = excluded.source_id,
            novel_id = excluded.novel_id,
            title = excluded.title,
            cost = excluded.cost,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at,
            deleted_at = NULL`,
        )
        .run(
          id,
          String(quote.sourceId ?? ""),
          String(quote.novelId ?? ""),
          String(quote.title ?? ""),
          Number(quote.cost ?? 0),
          Number(quote.expiresAt ?? 0),
          now,
        );
      return;
    }

    const namespace = kind === "setting" ? "novel" : `novel:${kind}`;
    this.db
      .prepare(
        `INSERT INTO app_kv (namespace, key, value_json, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      )
      .run(namespace, id, JSON.stringify(val), now);
  }

  delete(kind: string, id: string): void {
    const now = Date.now();
    if (kind === "source-script") {
      this.db
        .prepare(
          `UPDATE novel_sources
           SET has_script = 0,
               script = '',
               runtime_data_json = CASE WHEN has_settings = 0 THEN '{}' ELSE runtime_data_json END,
               deleted_at = CASE WHEN has_settings = 0 THEN ? ELSE deleted_at END,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .run(now, now, id);
      return;
    }
    if (kind === "source") {
      this.db
        .prepare(
          `UPDATE novel_sources
           SET has_settings = 0,
               settings_json = '{}',
               runtime_data_json = CASE WHEN has_script = 0 THEN '{}' ELSE runtime_data_json END,
               deleted_at = CASE WHEN has_script = 0 THEN ? ELSE deleted_at END,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .run(now, now, id);
      return;
    }
    if (kind === "source-data") {
      this.db
        .prepare(
          `UPDATE novel_sources
           SET runtime_data_json = '{}', updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id);
      return;
    }
    if (kind === "book") {
      this.db
        .prepare(
          `UPDATE novels
           SET has_details = 0,
               details_json = NULL,
               last_chapter_id = NULL,
               opened_at = CASE WHEN summary_json IS NULL THEN NULL ELSE opened_at END,
               deleted_at = CASE WHEN summary_json IS NULL THEN ? ELSE deleted_at END,
               updated_at = ?
           WHERE book_key = ? AND deleted_at IS NULL`,
        )
        .run(now, now, id);
      const stillActive = this.db
        .prepare("SELECT 1 FROM novels WHERE book_key = ? AND deleted_at IS NULL")
        .get(id);
      if (!stillActive) this.unified.deleteSearchDocument("novel", id, now);
      return;
    }
    if (kind === "summary") {
      this.db
        .prepare(
          `UPDATE novels
           SET summary_json = NULL,
               opened_at = CASE WHEN has_details = 0 THEN NULL ELSE opened_at END,
               last_chapter_id = CASE WHEN has_details = 0 THEN NULL ELSE last_chapter_id END,
               deleted_at = CASE WHEN has_details = 0 THEN ? ELSE deleted_at END,
               updated_at = ?
           WHERE book_key = ? AND deleted_at IS NULL`,
        )
        .run(now, now, id);
      const stillActive = this.db
        .prepare("SELECT 1 FROM novels WHERE book_key = ? AND deleted_at IS NULL")
        .get(id);
      if (!stillActive) this.unified.deleteSearchDocument("novel", id, now);
      return;
    }
    if (COLLECTION_KINDS.has(kind)) {
      this.db
        .prepare(
          "UPDATE novel_collections SET deleted_at = ?, updated_at = ? WHERE list_name = ? AND book_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, kind, id);
      return;
    }
    if (kind === "progress") {
      this.db
        .prepare(
          "UPDATE novel_progress SET deleted_at = ?, updated_at = ? WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "bookmark") {
      this.db
        .prepare(
          "UPDATE novel_bookmarks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "download") {
      this.db
        .prepare(
          "UPDATE novel_downloads SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "cache") {
      this.db
        .prepare(
          "UPDATE novel_chapter_cache SET deleted_at = ?, updated_at = ? WHERE chapter_key = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "cover") {
      this.db
        .prepare(
          "UPDATE novel_covers SET deleted_at = ?, updated_at = ? WHERE cover_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    if (kind === "quote") {
      this.db
        .prepare(
          "UPDATE novel_export_quotes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      return;
    }
    const namespace = kind === "setting" ? "novel" : `novel:${kind}`;
    this.db
      .prepare(
        "UPDATE app_kv SET deleted_at = ?, updated_at = ? WHERE namespace = ? AND key = ? AND deleted_at IS NULL",
      )
      .run(now, now, namespace, id);
  }

  clear(kind: string): void {
    const now = Date.now();
    if (COLLECTION_KINDS.has(kind)) {
      this.db
        .prepare(
          "UPDATE novel_collections SET deleted_at = ?, updated_at = ? WHERE list_name = ? AND deleted_at IS NULL",
        )
        .run(now, now, kind);
      return;
    }
    if (kind === "cache") {
      this.db
        .prepare(
          "UPDATE novel_chapter_cache SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
        )
        .run(now, now);
      return;
    }
    if (kind === "quote") {
      this.db
        .prepare(
          "UPDATE novel_export_quotes SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
        )
        .run(now, now);
      return;
    }
    if (kind === "cover") {
      this.db
        .prepare(
          "UPDATE novel_covers SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
        )
        .run(now, now);
      return;
    }
    const namespace = kind === "setting" ? "novel" : `novel:${kind}`;
    this.db
      .prepare(
        "UPDATE app_kv SET deleted_at = ?, updated_at = ? WHERE namespace = ? AND deleted_at IS NULL",
      )
      .run(now, now, namespace);
  }

  close(): void {
    if (this.ownsDb) {
      this.unified.close();
    }
  }
}
