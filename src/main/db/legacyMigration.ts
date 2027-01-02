import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flattenComicTags, upsertSearchDocument } from "./fts";
import { createSnapshotBackup } from "./migrations";
import type {
  BackupManifest,
  LegacyMigrationReport,
  LegacyPaths,
  LegacySourceKey,
  LegacySourceReport,
} from "./types";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function comicKeyFromRef(sourceId: string, comicId: string): string {
  return sha256(JSON.stringify([sourceId, comicId]));
}

function bookKeyFromRef(sourceId: string, novelId: string): string {
  return sha256(JSON.stringify([sourceId, novelId]));
}

function inferMusicProvider(id: string, item?: Record<string, any>): string {
  if (typeof item?.sourceRef?.provider === "string") {
    return item.sourceRef.provider;
  }
  const match = /^(?:online|navidrome):([^:]+)/.exec(id);
  if (match) return match[1]!;
  if (id.startsWith("navidrome:")) return "navidrome";
  return "";
}

function resolveDefaultLegacyPaths(
  userDataDir?: string,
  overrides?: LegacyPaths,
): Required<LegacyPaths> {
  const comicOnlineDb =
    overrides?.comicOnlineDb ??
    (userDataDir ? path.join(userDataDir, "comic-online.sqlite") : "");

  let onlineNovelsDb = overrides?.onlineNovelsDb ?? "";
  if (!onlineNovelsDb && userDataDir) {
    // Historically Kaleid stored novels under `novel-online/library.sqlite`;
    // also support `online-novels/library.sqlite` if present.
    const primary = path.join(userDataDir, "novel-online", "library.sqlite");
    const alternate = path.join(userDataDir, "online-novels", "library.sqlite");
    onlineNovelsDb = fs.existsSync(primary)
      ? primary
      : fs.existsSync(alternate)
        ? alternate
        : primary;
  }

  const musicStateJson =
    overrides?.musicStateJson ??
    (userDataDir ? path.join(userDataDir, "music", "state.json") : "");
  const musicSqliteDb =
    overrides?.musicSqliteDb ??
    (userDataDir ? path.join(userDataDir, "music", "music.sqlite") : "");

  return {
    comicOnlineDb,
    onlineNovelsDb,
    musicStateJson,
    musicSqliteDb,
  };
}

function isLegacySourceCompleted(
  db: DatabaseSync,
  sourceKey: LegacySourceKey,
): boolean {
  const row = db
    .prepare("SELECT status FROM legacy_imports WHERE source_key = ?")
    .get(sourceKey) as { status: string } | undefined;
  return row?.status === "completed";
}

function recordLegacyImport(
  db: DatabaseSync,
  entry: {
    sourceKey: LegacySourceKey;
    sourcePath: string;
    backupPath: string | null;
    status: "completed";
    importedCount: number;
    skippedMalformedCount: number;
  },
): void {
  db.prepare(
    `INSERT INTO legacy_imports (
      source_key, source_path, backup_path, status, imported_count, imported_at, details_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      source_path = excluded.source_path,
      backup_path = excluded.backup_path,
      status = excluded.status,
      imported_count = excluded.imported_count,
      imported_at = excluded.imported_at,
      details_json = excluded.details_json`,
  ).run(
    entry.sourceKey,
    entry.sourcePath,
    entry.backupPath,
    entry.status,
    entry.importedCount,
    Date.now(),
    JSON.stringify({ skippedMalformedCount: entry.skippedMalformedCount }),
  );
}

function readLegacyKvRecords(
  legacyFile: string,
): { kind: string; id: string; value: string }[] {
  const legacyDb = new DatabaseSync(legacyFile, { readOnly: true });
  try {
    const hasRecords = legacyDb
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'records'",
      )
      .get();
    if (!hasRecords) {
      throw new Error("Legacy database does not contain a records table");
    }
    return legacyDb
      .prepare("SELECT kind, id, value FROM records ORDER BY rowid ASC")
      .all() as { kind: string; id: string; value: string }[];
  } finally {
    legacyDb.close();
  }
}

function safeJsonParse(raw: string): { ok: true; value: any } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function migrateComicOnlineLegacy(
  db: DatabaseSync,
  legacyFile: string,
  backupDir: string | null,
): LegacySourceReport {
  const sourceKey: LegacySourceKey = "comic-online";
  if (isLegacySourceCompleted(db, sourceKey)) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "already_migrated",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }
  if (!legacyFile || !fs.existsSync(legacyFile)) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "skipped_missing",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }

  let rows: { kind: string; id: string; value: string }[];
  try {
    rows = readLegacyKvRecords(legacyFile);
  } catch (error) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = Date.now();
  let importedCount = 0;
  let skippedMalformedCount = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      const parsed = safeJsonParse(row.value);
      if (!parsed.ok) {
        skippedMalformedCount++;
        continue;
      }
      const val = parsed.value;

      if (row.kind === "source" && val && typeof val === "object") {
        const meta = val.meta && typeof val.meta === "object" ? val.meta : {};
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
        } = val;
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_sources (
              id, source_key, name, url, hash, script, enabled, meta_json, secret,
              error, has_update, image_epoch, extra_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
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
        importedCount += Number(result.changes);
      } else if (row.kind === "comic" && val && typeof val === "object") {
        const ref = val.ref && typeof val.ref === "object" ? val.ref : {};
        const details =
          val.details && typeof val.details === "object" ? val.details : {};
        const sourceId = String(ref.sourceId ?? details.sourceId ?? "");
        const comicId = String(ref.comicId ?? details.comicId ?? "");
        const title = String(details.title ?? "");
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comics (
              comic_key, source_id, comic_id, title, subtitle, cover, description,
              uploader, favorite, opened_at, last_chapter_id, details_json,
              preferences_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            sourceId,
            comicId,
            title,
            typeof details.subtitle === "string" ? details.subtitle : null,
            String(details.cover ?? ""),
            typeof details.description === "string"
              ? details.description
              : null,
            typeof details.uploader === "string" ? details.uploader : null,
            val.favorite ? 1 : 0,
            typeof val.opened === "number" ? val.opened : null,
            val.lastChapterId != null ? String(val.lastChapterId) : null,
            JSON.stringify(details),
            val.preferences !== undefined
              ? JSON.stringify(val.preferences)
              : null,
            now,
          );
        if (Number(result.changes) > 0) {
          importedCount++;
          upsertSearchDocument(db, {
            entityType: "comic",
            entityId: row.id,
            sourceId,
            title,
            subtitle:
              typeof details.subtitle === "string" ? details.subtitle : "",
            author:
              typeof details.uploader === "string" ? details.uploader : "",
            tags: flattenComicTags(details.tags),
            description:
              typeof details.description === "string"
                ? details.description
                : "",
            updatedAt: now,
          });
        }
      } else if (row.kind === "progress" && val && typeof val === "object") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_progress (
              chapter_key, page, comic_offset, completed, progress_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            typeof val.page === "number" ? val.page : null,
            typeof val.comicOffset === "number" ? val.comicOffset : null,
            val.completed ? 1 : 0,
            JSON.stringify(val),
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "download" && val && typeof val === "object") {
        const sourceId = String(val.sourceId ?? "");
        const comicId = String(val.comicId ?? "");
        const cKey = comicKeyFromRef(sourceId, comicId);
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_downloads (
              id, comic_key, source_id, comic_id, chapter_id, title, comic_title,
              state, done, total, error, directory, pages_json, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            cKey,
            sourceId,
            comicId,
            val.chapterId != null ? String(val.chapterId) : null,
            String(val.title ?? ""),
            String(val.comicTitle ?? ""),
            String(val.state ?? "paused"),
            Number(val.done ?? 0),
            Number(val.total ?? 0),
            typeof val.error === "string" ? val.error : null,
            String(val.directory ?? ""),
            JSON.stringify(Array.isArray(val.pages) ? val.pages : []),
            Number(val.createdAt ?? now),
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "downloadCover" && typeof val === "string") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_download_covers (
              comic_key, file_path, updated_at, deleted_at
            ) VALUES (?, ?, ?, NULL)`,
          )
          .run(row.id, val, now);
        importedCount += Number(result.changes);
      } else if (row.kind === "favoriteId" && val != null) {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_favorite_ids (
              comic_key, favorite_id, updated_at, deleted_at
            ) VALUES (?, ?, ?, NULL)`,
          )
          .run(row.id, String(val), now);
        importedCount += Number(result.changes);
      } else if (row.kind.startsWith("hub:") && val && typeof val === "object") {
        const listName = row.kind.slice("hub:".length);
        const ref = val.ref && typeof val.ref === "object" ? val.ref : {};
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_hub_items (
              list_name, item_id, ref_kind, source_id, comic_id, media_id,
              added_at, ref_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            listName,
            row.id,
            String(ref.kind ?? "online"),
            typeof ref.sourceId === "string" ? ref.sourceId : null,
            typeof ref.comicId === "string" ? ref.comicId : null,
            typeof ref.mediaId === "string" ? ref.mediaId : null,
            Number(val.addedAt ?? now),
            JSON.stringify(ref),
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "follow" && val && typeof val === "object") {
        const ref = val.ref && typeof val.ref === "object" ? val.ref : {};
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_follows (
              follow_id, source_id, comic_id, added_at, checked_at, error,
              baseline_chapter_ids_json, new_chapter_ids_json, ref_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            String(ref.sourceId ?? ""),
            String(ref.comicId ?? ""),
            Number(val.addedAt ?? now),
            typeof val.checkedAt === "number" ? val.checkedAt : null,
            typeof val.error === "string" ? val.error : null,
            JSON.stringify(
              Array.isArray(val.baselineChapterIds)
                ? val.baselineChapterIds
                : [],
            ),
            JSON.stringify(
              Array.isArray(val.newChapterIds) ? val.newChapterIds : [],
            ),
            JSON.stringify(ref),
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "bookmark" && val && typeof val === "object") {
        const bookmark =
          val.bookmark && typeof val.bookmark === "object" ? val.bookmark : val;
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_bookmarks (
              id, chapter_key, page, offset, bookmark_json, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            String(val.chapterKey ?? ""),
            Number(bookmark.page ?? 0),
            Number(bookmark.offset ?? 0),
            JSON.stringify(bookmark),
            Number(bookmark.createdAt ?? now),
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "asset" && val && typeof val === "object") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO comic_assets (
              token, source_id, comic_id, chapter_id, url, page_index, thumbnail, preview, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            row.id,
            String(val.sourceId ?? ""),
            String(val.comicId ?? ""),
            val.chapterId != null ? String(val.chapterId) : null,
            String(val.url ?? ""),
            Number(val.index ?? 0),
            val.thumbnail ? 1 : 0,
            val.preview ? 1 : 0,
            now,
          );
        importedCount += Number(result.changes);
      } else if (row.kind === "preferences") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO app_kv (
              namespace, key, value_json, updated_at, deleted_at
            ) VALUES ('comic', ?, ?, ?, NULL)`,
          )
          .run(row.id, JSON.stringify(val), now);
        importedCount += Number(result.changes);
      } else {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO app_kv (
              namespace, key, value_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, NULL)`,
          )
          .run(`comic:${row.kind}`, row.id, JSON.stringify(val), now);
        importedCount += Number(result.changes);
      }
    }

    recordLegacyImport(db, {
      sourceKey,
      sourcePath: legacyFile,
      backupPath: backupDir,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    });
    db.exec("COMMIT");

    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function migrateOnlineNovelsLegacy(
  db: DatabaseSync,
  legacyFile: string,
  backupDir: string | null,
): LegacySourceReport {
  const sourceKey: LegacySourceKey = "online-novels";
  if (isLegacySourceCompleted(db, sourceKey)) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "already_migrated",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }
  if (!legacyFile || !fs.existsSync(legacyFile)) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "skipped_missing",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }

  let rows: { kind: string; id: string; value: string }[];
  try {
    rows = readLegacyKvRecords(legacyFile);
  } catch (error) {
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = Date.now();
  let importedCount = 0;
  let skippedMalformedCount = 0;

  // Group multi-kind entities (sources & novels) so related records merge cleanly
  // while still using INSERT OR IGNORE to avoid overwriting newer unified rows.
  const sourceScripts = new Map<string, any>();
  const sourceSettings = new Map<string, any>();
  const sourceData = new Map<string, any>();
  const novelBooks = new Map<string, any>();
  const novelSummaries = new Map<string, any>();
  const otherRows: { kind: string; id: string; val: any; order: number }[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const parsed = safeJsonParse(row.value);
    if (!parsed.ok) {
      skippedMalformedCount++;
      continue;
    }
    const val = parsed.value;
    if (row.kind === "source-script" && val && typeof val === "object") {
      sourceScripts.set(row.id, val);
    } else if (row.kind === "source" && val && typeof val === "object") {
      sourceSettings.set(row.id, val);
    } else if (row.kind === "source-data" && val && typeof val === "object") {
      sourceData.set(row.id, val);
    } else if (row.kind === "book" && val && typeof val === "object") {
      novelBooks.set(row.id, val);
    } else if (row.kind === "summary" && val && typeof val === "object") {
      novelSummaries.set(row.id, val);
    } else {
      otherRows.push({ kind: row.kind, id: row.id, val, order: i });
    }
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    // 1. Sources
    const allSourceIds = new Set([
      ...sourceScripts.keys(),
      ...sourceSettings.keys(),
      ...sourceData.keys(),
    ]);
    for (const id of allSourceIds) {
      const scriptRec = sourceScripts.get(id);
      const settingsRec = sourceSettings.get(id);
      const dataRec = sourceData.get(id);
      const meta =
        scriptRec?.meta && typeof scriptRec.meta === "object"
          ? scriptRec.meta
          : {};
      const enabled =
        settingsRec?.enabled !== undefined
          ? settingsRec.enabled !== false
          : scriptRec?.settings?.enabled !== false;

      const result = db
        .prepare(
          `INSERT OR IGNORE INTO novel_sources (
            id, name, url, hash, script, has_script, has_settings, enabled,
            meta_json, settings_json, script_settings_json, runtime_data_json,
            error, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          String(meta.name ?? ""),
          String(scriptRec?.url ?? meta.url ?? ""),
          String(scriptRec?.hash ?? ""),
          String(scriptRec?.script ?? ""),
          scriptRec ? 1 : 0,
          settingsRec ? 1 : 0,
          enabled ? 1 : 0,
          JSON.stringify(meta),
          JSON.stringify(settingsRec ?? {}),
          JSON.stringify(scriptRec?.settings ?? {}),
          JSON.stringify(dataRec ?? {}),
          typeof scriptRec?.error === "string" ? scriptRec.error : null,
          now,
        );
      importedCount += Number(result.changes);
    }

    // 2. Novels (merged book + summary)
    const allBookKeys = new Set([
      ...novelBooks.keys(),
      ...novelSummaries.keys(),
    ]);
    for (const key of allBookKeys) {
      const book = novelBooks.get(key);
      const summary = novelSummaries.get(key);
      const primary = book ?? summary;
      const sourceId = String(primary.sourceId ?? "");
      const novelId = String(primary.novelId ?? "");
      const title = String(primary.title ?? "");
      const author =
        typeof primary.author === "string" ? primary.author : null;
      const cover = typeof primary.cover === "string" ? primary.cover : null;
      const description =
        typeof primary.description === "string" ? primary.description : null;
      const remoteUpdatedAt =
        typeof primary.updatedAt === "string" ? primary.updatedAt : null;
      const openedAt =
        typeof book?.openedAt === "number"
          ? book.openedAt
          : typeof summary?.openedAt === "number"
            ? summary.openedAt
            : null;
      const lastChapterId =
        typeof book?.lastChapterId === "string" ? book.lastChapterId : null;

      const result = db
        .prepare(
          `INSERT OR IGNORE INTO novels (
            book_key, source_id, novel_id, title, author, cover, description,
            remote_updated_at, opened_at, last_chapter_id, has_details,
            summary_json, details_json, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          key,
          sourceId,
          novelId,
          title,
          author,
          cover,
          description,
          remoteUpdatedAt,
          openedAt,
          lastChapterId,
          book ? 1 : 0,
          summary ? JSON.stringify(summary) : null,
          book ? JSON.stringify(book) : null,
          now,
        );
      if (Number(result.changes) > 0) {
        importedCount++;
        upsertSearchDocument(db, {
          entityType: "novel",
          entityId: key,
          sourceId,
          title,
          author: author ?? "",
          description: description ?? "",
          updatedAt: now,
        });
      }
    }

    // 3. Remaining kinds
    for (const { kind, id, val, order } of otherRows) {
      if (
        ["shelf", "readLater", "following", "history"].includes(kind) &&
        val &&
        typeof val === "object"
      ) {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_collections (
              list_name, book_key, source_id, novel_id, payload_json,
              baseline_json, new_chapter_ids_json, checked_at, error,
              added_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            kind,
            id,
            String(val.sourceId ?? ""),
            String(val.novelId ?? ""),
            JSON.stringify(val),
            Array.isArray(val.baseline) ? JSON.stringify(val.baseline) : null,
            Array.isArray(val.newChapterIds)
              ? JSON.stringify(val.newChapterIds)
              : null,
            typeof val.checkedAt === "number" ? val.checkedAt : null,
            typeof val.error === "string" ? val.error : null,
            now + order,
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "progress" && val && typeof val === "object") {
        const inner =
          val.progress && typeof val.progress === "object" ? val.progress : val;
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_progress (
              chapter_key, completed, version, progress_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            inner.completed ? 1 : 0,
            typeof val.version === "number" ? val.version : null,
            JSON.stringify(val),
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "bookmark" && val && typeof val === "object") {
        const sourceId = String(val.sourceId ?? "");
        const novelId = String(val.novelId ?? "");
        const bKey =
          sourceId && novelId ? bookKeyFromRef(sourceId, novelId) : "";
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_bookmarks (
              id, book_key, source_id, novel_id, chapter_id, title,
              progress_json, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            bKey,
            sourceId,
            novelId,
            String(val.chapterId ?? ""),
            String(val.title ?? ""),
            JSON.stringify(val.progress ?? {}),
            Number(val.createdAt ?? now),
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "download" && val && typeof val === "object") {
        const sourceId = String(val.sourceId ?? "");
        const novelId = String(val.novelId ?? "");
        const bKey = bookKeyFromRef(sourceId, novelId);
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_downloads (
              id, book_key, source_id, novel_id, chapter_id, title, novel_title,
              state, size, error, retry_at, retry_count, directory, bundle_json,
              created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            bKey,
            sourceId,
            novelId,
            String(val.chapterId ?? ""),
            String(val.title ?? ""),
            String(val.novelTitle ?? ""),
            String(val.state ?? "paused"),
            typeof val.size === "number" ? val.size : null,
            typeof val.error === "string" ? val.error : null,
            typeof val.retryAt === "number" ? val.retryAt : null,
            typeof val.retryCount === "number" ? val.retryCount : null,
            String(val.directory ?? ""),
            val.bundle ? JSON.stringify(val.bundle) : null,
            Number(val.createdAt ?? now),
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "cache" && val && typeof val === "object") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_chapter_cache (
              chapter_key, file_path, hash, version, required_font, size, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            String(val.file ?? ""),
            String(val.hash ?? ""),
            Number(val.version ?? 0),
            val.requiredFont ? 1 : 0,
            Number(val.size ?? 0),
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "cover" && val && typeof val === "object") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_covers (
              cover_id, source_id, url, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, NULL)`,
          )
          .run(id, String(val.sourceId ?? ""), String(val.url ?? ""), now);
        importedCount += Number(result.changes);
      } else if (kind === "quote" && val && typeof val === "object") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO novel_export_quotes (
              id, source_id, novel_id, title, cost, expires_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            String(val.sourceId ?? ""),
            String(val.novelId ?? ""),
            String(val.title ?? ""),
            Number(val.cost ?? 0),
            Number(val.expiresAt ?? 0),
            now,
          );
        importedCount += Number(result.changes);
      } else if (kind === "setting") {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO app_kv (
              namespace, key, value_json, updated_at, deleted_at
            ) VALUES ('novel', ?, ?, ?, NULL)`,
          )
          .run(id, JSON.stringify(val), now);
        importedCount += Number(result.changes);
      } else {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO app_kv (
              namespace, key, value_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, NULL)`,
          )
          .run(`novel:${kind}`, id, JSON.stringify(val), now);
        importedCount += Number(result.changes);
      }
    }

    recordLegacyImport(db, {
      sourceKey,
      sourcePath: legacyFile,
      backupPath: backupDir,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    });
    db.exec("COMMIT");

    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    return {
      sourceKey,
      sourcePath: legacyFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function insertMusicRemoteItem(
  db: DatabaseSync,
  item: {
    id: string;
    dataJson: string;
    parsed: Record<string, any>;
    favorite: number;
    openedAt: number | null;
    now: number;
  },
): boolean {
  const provider = inferMusicProvider(item.id, item.parsed);
  const title = String(item.parsed.title ?? "");
  const artist = String(item.parsed.artist ?? "");
  const album = String(item.parsed.album ?? "");
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO music_remote_media (
        id, provider, title, artist, album, data_json, favorite, opened_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      item.id,
      provider,
      title,
      artist,
      album,
      item.dataJson,
      item.favorite ? 1 : 0,
      item.openedAt,
      item.now,
    );
  if (Number(result.changes) > 0) {
    upsertSearchDocument(db, {
      entityType: "music",
      entityId: item.id,
      sourceId: provider,
      title,
      subtitle: album,
      author: artist,
      updatedAt: item.now,
    });
    return true;
  }
  return false;
}

function migrateMusicStateJsonLegacy(
  db: DatabaseSync,
  stateJsonFile: string,
  backupDir: string | null,
): LegacySourceReport {
  const sourceKey: LegacySourceKey = "music-state";
  if (isLegacySourceCompleted(db, sourceKey)) {
    return {
      sourceKey,
      sourcePath: stateJsonFile,
      status: "already_migrated",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }
  if (!stateJsonFile || !fs.existsSync(stateJsonFile)) {
    return {
      sourceKey,
      sourcePath: stateJsonFile,
      status: "skipped_missing",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }

  let parsed: Record<string, any>;
  try {
    const raw = fs.readFileSync(stateJsonFile, "utf8");
    const json = JSON.parse(raw);
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error("music/state.json root must be a JSON object");
    }
    parsed = json;
  } catch (error) {
    return {
      sourceKey,
      sourcePath: stateJsonFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = Date.now();
  let importedCount = 0;
  let skippedMalformedCount = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [key, value] of Object.entries(parsed)) {
      if (value === undefined) continue;

      if (key === "playlists" && Array.isArray(value)) {
        for (const playlist of value) {
          if (
            !playlist ||
            typeof playlist !== "object" ||
            typeof playlist.id !== "string"
          ) {
            skippedMalformedCount++;
            continue;
          }
          const plResult = db
            .prepare(
              `INSERT OR IGNORE INTO music_playlists (
                id, name, created_at, updated_at, deleted_at
              ) VALUES (?, ?, ?, ?, NULL)`,
            )
            .run(
              playlist.id,
              String(playlist.name ?? ""),
              Number(playlist.createdAt ?? now),
              Number(playlist.updatedAt ?? now),
            );
          if (Number(plResult.changes) > 0) {
            importedCount++;
            const songIds: string[] = Array.isArray(playlist.songIds)
              ? [...new Set<string>(playlist.songIds.map((item: unknown) => String(item)))]
              : [];
            for (let i = 0; i < songIds.length; i++) {
              db.prepare(
                `INSERT OR IGNORE INTO music_playlist_items (
                  playlist_id, song_id, position, updated_at, deleted_at
                ) VALUES (?, ?, ?, ?, NULL)`,
              ).run(playlist.id, songIds[i]!, i, now);
            }
          }
        }
        // Also record playlistsInitialized marker so upgrade() knows legacy playlists existed.
        db.prepare(
          `INSERT OR IGNORE INTO music_state (key, value_json, updated_at, deleted_at)
           VALUES ('playlistsInitialized', 'true', ?, NULL)`,
        ).run(now);
      } else if (key === "catalog" && value && typeof value === "object") {
        for (const item of Object.values(value) as any[]) {
          if (!item || typeof item !== "object" || typeof item.id !== "string") {
            skippedMalformedCount++;
            continue;
          }
          if (
            insertMusicRemoteItem(db, {
              id: item.id,
              dataJson: JSON.stringify(item),
              parsed: item,
              favorite: item.favorite ? 1 : 0,
              openedAt:
                typeof item.lastOpened === "number" ? item.lastOpened : null,
              now,
            })
          ) {
            importedCount++;
          }
        }
      } else {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO music_state (
              key, value_json, updated_at, deleted_at
            ) VALUES (?, ?, ?, NULL)`,
          )
          .run(key, JSON.stringify(value), now);
        importedCount += Number(result.changes);
      }
    }

    recordLegacyImport(db, {
      sourceKey,
      sourcePath: stateJsonFile,
      backupPath: backupDir,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    });
    db.exec("COMMIT");

    return {
      sourceKey,
      sourcePath: stateJsonFile,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    return {
      sourceKey,
      sourcePath: stateJsonFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function migrateMusicSqliteLegacy(
  db: DatabaseSync,
  musicSqliteFile: string,
  backupDir: string | null,
): LegacySourceReport {
  const sourceKey: LegacySourceKey = "music-sqlite";
  if (isLegacySourceCompleted(db, sourceKey)) {
    return {
      sourceKey,
      sourcePath: musicSqliteFile,
      status: "already_migrated",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }
  if (!musicSqliteFile || !fs.existsSync(musicSqliteFile)) {
    return {
      sourceKey,
      sourcePath: musicSqliteFile,
      status: "skipped_missing",
      importedCount: 0,
      skippedMalformedCount: 0,
    };
  }

  let rows: {
    id: string;
    data: string;
    favorite: number;
    opened: number | null;
  }[];
  try {
    const legacyDb = new DatabaseSync(musicSqliteFile, { readOnly: true });
    try {
      const hasTable = legacyDb
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_media'",
        )
        .get();
      if (!hasTable) {
        throw new Error(
          "Legacy music.sqlite does not contain remote_media table",
        );
      }
      rows = legacyDb
        .prepare("SELECT id, data, favorite, opened FROM remote_media")
        .all() as {
        id: string;
        data: string;
        favorite: number;
        opened: number | null;
      }[];
    } finally {
      legacyDb.close();
    }
  } catch (error) {
    return {
      sourceKey,
      sourcePath: musicSqliteFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = Date.now();
  let importedCount = 0;
  let skippedMalformedCount = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      const parsed = safeJsonParse(row.data);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
        skippedMalformedCount++;
        continue;
      }
      if (
        insertMusicRemoteItem(db, {
          id: row.id,
          dataJson: row.data,
          parsed: parsed.value,
          favorite: row.favorite ? 1 : 0,
          openedAt: typeof row.opened === "number" ? row.opened : null,
          now,
        })
      ) {
        importedCount++;
      }
    }

    recordLegacyImport(db, {
      sourceKey,
      sourcePath: musicSqliteFile,
      backupPath: backupDir,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    });
    db.exec("COMMIT");

    return {
      sourceKey,
      sourcePath: musicSqliteFile,
      status: "completed",
      importedCount,
      skippedMalformedCount,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    return {
      sourceKey,
      sourcePath: musicSqliteFile,
      status: "failed",
      importedCount: 0,
      skippedMalformedCount,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function migrateLegacyDatabases(
  db: DatabaseSync,
  options: {
    userDataDir?: string;
    backupRoot?: string;
    legacyPaths?: LegacyPaths;
  } = {},
): LegacyMigrationReport {
  const resolved = resolveDefaultLegacyPaths(
    options.userDataDir,
    options.legacyPaths,
  );

  // Determine which legacy files exist AND have not yet been migrated.
  const backupCandidates: { sourcePath: string; relativeName: string }[] = [];
  if (
    resolved.comicOnlineDb &&
    fs.existsSync(resolved.comicOnlineDb) &&
    !isLegacySourceCompleted(db, "comic-online")
  ) {
    backupCandidates.push({
      sourcePath: resolved.comicOnlineDb,
      relativeName: "comic-online.sqlite",
    });
  }
  if (
    resolved.onlineNovelsDb &&
    fs.existsSync(resolved.onlineNovelsDb) &&
    !isLegacySourceCompleted(db, "online-novels")
  ) {
    backupCandidates.push({
      sourcePath: resolved.onlineNovelsDb,
      relativeName: path.join("online-novels", "library.sqlite"),
    });
  }
  if (
    resolved.musicStateJson &&
    fs.existsSync(resolved.musicStateJson) &&
    !isLegacySourceCompleted(db, "music-state")
  ) {
    backupCandidates.push({
      sourcePath: resolved.musicStateJson,
      relativeName: path.join("music", "state.json"),
    });
  }
  if (
    resolved.musicSqliteDb &&
    fs.existsSync(resolved.musicSqliteDb) &&
    !isLegacySourceCompleted(db, "music-sqlite")
  ) {
    backupCandidates.push({
      sourcePath: resolved.musicSqliteDb,
      relativeName: path.join("music", "music.sqlite"),
    });
  }

  let backup: BackupManifest | null = null;
  if (backupCandidates.length > 0) {
    const backupRoot =
      options.backupRoot ||
      (options.userDataDir
        ? path.join(options.userDataDir, "backups")
        : path.join(path.dirname(backupCandidates[0]!.sourcePath), "backups"));
    backup = createSnapshotBackup({
      backupRoot,
      reason: "legacy-migration",
      files: backupCandidates,
    });
  }

  const backupDir = backup?.backupDir ?? null;
  const sources: LegacySourceReport[] = [
    migrateComicOnlineLegacy(db, resolved.comicOnlineDb, backupDir),
    migrateOnlineNovelsLegacy(db, resolved.onlineNovelsDb, backupDir),
    migrateMusicStateJsonLegacy(db, resolved.musicStateJson, backupDir),
    migrateMusicSqliteLegacy(db, resolved.musicSqliteDb, backupDir),
  ];

  return { backup, sources };
}
