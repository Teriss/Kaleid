import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  UNIFIED_DB_FILENAME,
  escapeFtsQuery,
  openUnifiedDatabase,
  runMigrations,
  type Migration,
} from "../../src/main/db";

const tempDirs: string[] = [];

function makeTempDir(prefix = "kaleid-unified-db-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function seedLegacyComicDb(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE records(kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id));
      PRAGMA user_version = 1;
    `);
    const insert = db.prepare(
      "INSERT INTO records(kind, id, value) VALUES(?, ?, ?)",
    );
    const comicKey = sha256(JSON.stringify(["src-comic-1", "c-100"]));
    const chapterKey = sha256(JSON.stringify(["src-comic-1", "c-100", "ch-1"]));
    const readLaterRef = {
      kind: "online",
      sourceId: "src-comic-1",
      comicId: "c-100",
    };
    const followId = sha256(JSON.stringify(readLaterRef));

    insert.run(
      "source",
      "src-comic-1",
      JSON.stringify({
        id: "src-comic-1",
        script: "class DemoComicSource {}",
        url: "https://example.org/comic.js",
        hash: "hash-1",
        enabled: true,
        meta: { key: "demo-comic", name: "测试漫画源", version: "1.0.0" },
        secret: "ZW5jcnlwdGVk",
      }),
    );
    insert.run(
      "comic",
      comicKey,
      JSON.stringify({
        ref: { sourceId: "src-comic-1", comicId: "c-100" },
        details: {
          sourceId: "src-comic-1",
          comicId: "c-100",
          title: "星际漫游指南",
          subtitle: "Starfarer",
          cover: "media://comic/cover1",
          description: "一部科幻冒险漫画",
          uploader: "银河画师",
          tags: { genre: ["科幻", "冒险"] },
          chapters: [{ id: "ch-1", title: "第一话" }],
          hasChapters: true,
          hasThumbnailLoader: false,
          favorite: true,
        },
        favorite: true,
        opened: 1700000100000,
        lastChapterId: "ch-1",
        preferences: { mode: "scroll" },
      }),
    );
    insert.run(
      "progress",
      chapterKey,
      JSON.stringify({ page: 12, comicOffset: 0.45, completed: false }),
    );
    insert.run(
      "download",
      chapterKey,
      JSON.stringify({
        id: chapterKey,
        sourceId: "src-comic-1",
        comicId: "c-100",
        chapterId: "ch-1",
        title: "第一话",
        comicTitle: "星际漫游指南",
        state: "completed",
        done: 20,
        total: 20,
        createdAt: 1700000200000,
        directory: "C:/downloads/starfarer/ch-1",
        pages: [{ file: "001.jpg", size: 12345, hash: "abc" }],
      }),
    );
    insert.run("downloadCover", comicKey, JSON.stringify("C:/downloads/cover.jpg"));
    insert.run("favoriteId", comicKey, JSON.stringify("remote-fav-77"));
    insert.run(
      "hub:readLater",
      followId,
      JSON.stringify({ ref: readLaterRef, addedAt: 1700000300000 }),
    );
    insert.run(
      "hub:following",
      followId,
      JSON.stringify({ ref: readLaterRef, addedAt: 1700000350000 }),
    );
    insert.run(
      "follow",
      followId,
      JSON.stringify({
        ref: { sourceId: "src-comic-1", comicId: "c-100" },
        addedAt: 1700000350000,
        checkedAt: 1700000400000,
        baselineChapterIds: ["ch-1"],
        newChapterIds: ["ch-2"],
      }),
    );
    insert.run(
      "bookmark",
      "bm-comic-1",
      JSON.stringify({
        chapterKey,
        bookmark: { id: "bm-comic-1", page: 5, offset: 0.2, createdAt: 1700000500000 },
      }),
    );
    insert.run(
      "asset",
      "tok-asset-1",
      JSON.stringify({
        sourceId: "src-comic-1",
        comicId: "c-100",
        chapterId: "ch-1",
        url: "https://example.org/p1.jpg",
        index: 0,
        thumbnail: false,
      }),
    );
    insert.run(
      "preferences",
      "repositories",
      JSON.stringify(["https://example.org/repo.json"]),
    );
    insert.run(
      "preferences",
      "downloadDirectory",
      JSON.stringify("C:/comics-dl"),
    );
  } finally {
    db.close();
  }
}

function seedLegacyNovelsDb(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE records(kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id));
      PRAGMA user_version = 1;
    `);
    const insert = db.prepare(
      "INSERT INTO records(kind, id, value) VALUES(?, ?, ?)",
    );
    const bookKey = sha256(JSON.stringify(["lightnovelshelf", "n-42"]));
    const chapterKey = sha256(
      JSON.stringify(["lightnovelshelf", "n-42", "vol-1"]),
    );

    insert.run(
      "source-script",
      "lightnovelshelf",
      JSON.stringify({
        id: "lightnovelshelf",
        script: "class LnsSource extends NovelSource {}",
        url: "https://example.org/lns.js",
        hash: "lns-hash",
        meta: {
          apiVersion: 1,
          id: "lightnovelshelf",
          name: "轻小说书架",
          version: "1.0.0",
          url: "https://example.org/",
          capabilities: {
            search: true,
            latest: true,
            popular: true,
            login: ["password"],
            exportEpub: false,
          },
          settings: {},
        },
        settings: { enabled: true },
      }),
    );
    insert.run(
      "source",
      "lightnovelshelf",
      JSON.stringify({
        enabled: true,
        apiNode: "https://api.example.org",
        credentials: "ZW5jcnlwdGVkLWNyZWRz",
      }),
    );
    insert.run(
      "source-data",
      "lightnovelshelf",
      JSON.stringify({ cursor: "abc" }),
    );
    insert.run(
      "summary",
      bookKey,
      JSON.stringify({
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        title: "异世界转生冒险录",
        author: "山田太郎",
        cover: "media://novel/cover/abc",
        description: "关于异世界魔法与冒险的轻小说",
      }),
    );
    insert.run(
      "book",
      bookKey,
      JSON.stringify({
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        title: "异世界转生冒险录",
        author: "山田太郎",
        cover: "media://novel/cover/abc",
        description: "关于异世界魔法与冒险的轻小说",
        chapters: [{ id: "vol-1", title: "第一卷", volume: "第一卷" }],
        lastChapterId: "vol-1",
        openedAt: 1700001000000,
      }),
    );
    insert.run(
      "shelf",
      bookKey,
      JSON.stringify({ sourceId: "lightnovelshelf", novelId: "n-42" }),
    );
    insert.run(
      "history",
      bookKey,
      JSON.stringify({ sourceId: "lightnovelshelf", novelId: "n-42" }),
    );
    insert.run(
      "following",
      bookKey,
      JSON.stringify({
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        baseline: ["vol-1"],
        newChapterIds: ["vol-2"],
        checkedAt: 1700001100000,
      }),
    );
    insert.run(
      "progress",
      chapterKey,
      JSON.stringify({
        progress: { cfi: "epubcfi(/6/4!/4/2)", completed: false },
        version: 3,
      }),
    );
    insert.run(
      "bookmark",
      "bm-novel-1",
      JSON.stringify({
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        chapterId: "vol-1",
        id: "bm-novel-1",
        title: "第一卷",
        progress: { cfi: "epubcfi(/6/4!/4/8)" },
        createdAt: 1700001200000,
      }),
    );
    insert.run(
      "download",
      chapterKey,
      JSON.stringify({
        id: chapterKey,
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        chapterId: "vol-1",
        title: "第一卷",
        novelTitle: "异世界转生冒险录",
        state: "completed",
        createdAt: 1700001300000,
        size: 4096,
        directory: "C:/novels-dl/book",
        bundle: {
          file: "C:/novels-dl/book/vol-1.epub",
          hash: "epub-hash",
          version: 3,
          requiredFont: false,
          size: 4096,
        },
      }),
    );
    insert.run(
      "cache",
      chapterKey,
      JSON.stringify({
        file: "C:/cache/vol-1.epub",
        hash: "epub-hash",
        version: 3,
        requiredFont: true,
        size: 4096,
      }),
    );
    insert.run(
      "cover",
      "cover-hash-1",
      JSON.stringify({
        sourceId: "lightnovelshelf",
        url: "https://example.org/cover.jpg",
      }),
    );
    insert.run(
      "quote",
      "quote-1",
      JSON.stringify({
        sourceId: "lightnovelshelf",
        novelId: "n-42",
        id: "quote-1",
        title: "异世界转生冒险录",
        cost: 10,
        expiresAt: 1900000000000,
      }),
    );
    insert.run("setting", "download-concurrency", JSON.stringify(3));
    insert.run(
      "setting",
      "repositories",
      JSON.stringify(["https://example.org/novel-repo.json"]),
    );
  } finally {
    db.close();
  }
}

function seedLegacyMusicFiles(musicDir: string): void {
  fs.mkdirSync(musicDir, { recursive: true });
  fs.writeFileSync(
    path.join(musicDir, "state.json"),
    JSON.stringify({
      session: {
        queueIds: ["online:netease:101"],
        currentId: "online:netease:101",
        position: 42,
      },
      playlists: [
        {
          id: "pl-1",
          name: "深夜歌单",
          songIds: ["online:netease:101", "local-song-1", "online:netease:101"],
          createdAt: 1700002000000,
          updatedAt: 1700002100000,
        },
      ],
      ai: {
        provider: "openai",
        url: "https://api.openai.com/v1/chat/completions",
        model: "gpt-4o-mini",
      },
      "ai-key": "ZW5jcnlwdGVkLWFpLWtleQ==",
      navidrome: {
        url: "https://nav.example.org",
        username: "alice",
        serverId: "srv-1",
      },
      "mini:alwaysOnTop": true,
      migrationVersion: 1,
      catalog: {
        "online:qq:202": {
          id: "online:qq:202",
          type: "music",
          title: "夜空中最亮的星",
          artist: "逃跑计划",
          album: "世界",
          favorite: true,
          lastOpened: 1700002200000,
          sourceRef: { kind: "online", provider: "qq" },
        },
      },
    }),
    "utf8",
  );

  const db = new DatabaseSync(path.join(musicDir, "music.sqlite"));
  try {
    db.exec(`
      CREATE TABLE remote_media(
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        favorite INTEGER NOT NULL DEFAULT 0,
        opened INTEGER
      );
    `);
    db.prepare(
      "INSERT INTO remote_media(id, data, favorite, opened) VALUES(?, ?, ?, ?)",
    ).run(
      "online:netease:101",
      JSON.stringify({
        id: "online:netease:101",
        type: "music",
        title: "晴天",
        artist: "周杰伦",
        album: "叶惠美",
        sourceRef: { kind: "online", provider: "netease" },
      }),
      1,
      1700002300000,
    );
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Unified SQLite schema, versioning, and backups", () => {
  it("creates fresh relational schema with WAL/FK pragmas, tombstone columns, and schema_migrations", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, UNIFIED_DB_FILENAME);
    const unified = openUnifiedDatabase({ dbPath, autoMigrateLegacy: false });
    try {
      expect(unified.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(unified.appliedMigrations()).toHaveLength(BUILTIN_MIGRATIONS.length);
      expect(unified.appliedMigrations()[0]?.name).toBe(
        "initial_unified_schema_and_fts5",
      );

      const journalMode = (
        unified.db.prepare("PRAGMA journal_mode").get() as {
          journal_mode: string;
        }
      ).journal_mode;
      const foreignKeys = (
        unified.db.prepare("PRAGMA foreign_keys").get() as {
          foreign_keys: number;
        }
      ).foreign_keys;
      expect(journalMode.toLowerCase()).toBe("wal");
      expect(foreignKeys).toBe(1);

      // Every core relational table must include updated_at and deleted_at tombstone columns.
      const coreTables = [
        "app_kv",
        "comic_sources",
        "comics",
        "comic_favorite_ids",
        "comic_download_covers",
        "comic_progress",
        "comic_hub_items",
        "comic_follows",
        "comic_bookmarks",
        "comic_downloads",
        "comic_assets",
        "novel_sources",
        "novels",
        "novel_collections",
        "novel_progress",
        "novel_bookmarks",
        "novel_downloads",
        "novel_chapter_cache",
        "novel_covers",
        "novel_export_quotes",
        "music_state",
        "music_playlists",
        "music_playlist_items",
        "music_remote_media",
        "search_documents",
      ];
      for (const table of coreTables) {
        const cols = new Set(
          (
            unified.db
              .prepare(`PRAGMA table_info(${table})`)
              .all() as { name: string }[]
          ).map((c) => c.name),
        );
        expect(cols.has("updated_at"), `${table} missing updated_at`).toBe(true);
        expect(cols.has("deleted_at"), `${table} missing deleted_at`).toBe(true);
      }
    } finally {
      unified.close();
    }
  });

  it("creates a pre-migration snapshot backup before upgrading schema versions and guards against downgrades", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, UNIFIED_DB_FILENAME);

    // Open at v1 first.
    const v1 = openUnifiedDatabase({ dbPath, autoMigrateLegacy: false });
    expect(v1.migrationResult.backup).toBeNull(); // Brand-new DB does not need pre-upgrade backup.
    v1.close();

    // Upgrade from v1 -> v2; snapshot backup must be created automatically.
    const v2Migration: Migration = {
      version: LATEST_SCHEMA_VERSION + 1,
      name: "add_sync_cursors_table",
      up(db) {
        db.exec(
          "CREATE TABLE sync_cursors(device_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);",
        );
      },
    };
    const v2 = openUnifiedDatabase({
      dbPath,
      autoMigrateLegacy: false,
      extraMigrations: [v2Migration],
    });
    try {
      expect(v2.schemaVersion()).toBe(LATEST_SCHEMA_VERSION + 1);
      expect(v2.migrationResult.backup).not.toBeNull();
      const backup = v2.migrationResult.backup!;
      expect(fs.existsSync(backup.manifestPath)).toBe(true);
      const primaryBackup = backup.files.find(
        (f) => f.sourcePath === path.resolve(dbPath),
      );
      expect(primaryBackup).toBeDefined();
      expect(primaryBackup!.bytes).toBeGreaterThan(0);
      for (const file of backup.files) {
        expect(fs.existsSync(file.backupPath)).toBe(true);
        expect(file.bytes).toBeGreaterThanOrEqual(0);
      }
    } finally {
      v2.close();
    }

    // Re-opening a v2 DB with only v1 migrations must fail with a clear upgrade error.
    expect(() =>
      openUnifiedDatabase({ dbPath, autoMigrateLegacy: false }),
    ).toThrow(/高于当前应用支持版本/);
  });

  it("rolls back the transaction cleanly when a migration fails mid-way", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, UNIFIED_DB_FILENAME);
    const unified = openUnifiedDatabase({ dbPath, autoMigrateLegacy: false });
    try {
      const failingMigration: Migration = {
        version: LATEST_SCHEMA_VERSION + 1,
        name: "broken_migration",
        up(db) {
          db.exec("CREATE TABLE partial_should_rollback(id TEXT PRIMARY KEY);");
          db.prepare(
            "INSERT INTO partial_should_rollback(id) VALUES(?)",
          ).run("row-1");
          throw new Error("Simulated migration crash");
        },
      };

      expect(() =>
        runMigrations(unified.db, [...BUILTIN_MIGRATIONS, failingMigration], {
          dbPath,
          backupBeforeMigrate: false,
        }),
      ).toThrow("Simulated migration crash");

      expect(unified.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(unified.appliedMigrations()).toHaveLength(
        BUILTIN_MIGRATIONS.length,
      );
      const leakedTable = unified.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_should_rollback'",
        )
        .get();
      expect(leakedTable).toBeUndefined();
    } finally {
      unified.close();
    }
  });
});

describe("Legacy DB/JSON migration and idempotency", () => {
  it("snapshots and migrates comic-online.sqlite, online-novels/library.sqlite, music/state.json, and music/music.sqlite", () => {
    const userDataDir = makeTempDir();
    seedLegacyComicDb(path.join(userDataDir, "comic-online.sqlite"));
    // Test alternate `online-novels/library.sqlite` layout as well as standard `novel-online/library.sqlite`.
    seedLegacyNovelsDb(
      path.join(userDataDir, "online-novels", "library.sqlite"),
    );
    seedLegacyMusicFiles(path.join(userDataDir, "music"));

    const dbPath = path.join(userDataDir, UNIFIED_DB_FILENAME);
    const unified = openUnifiedDatabase({ dbPath, userDataDir });
    try {
      const report = unified.legacyMigrationReport!;
      expect(report).not.toBeNull();
      expect(report.backup).not.toBeNull();
      expect(fs.existsSync(report.backup!.manifestPath)).toBe(true);
      expect(report.backup!.files.length).toBeGreaterThanOrEqual(4);

      for (const src of report.sources) {
        expect(src.status, `source ${src.sourceKey}`).toBe("completed");
        expect(src.importedCount).toBeGreaterThan(0);
      }

      // Verify Comics relational tables
      const comicRow = unified.db
        .prepare("SELECT title, favorite, last_chapter_id FROM comics")
        .get() as any;
      expect(comicRow).toMatchObject({
        title: "星际漫游指南",
        favorite: 1,
        last_chapter_id: "ch-1",
      });
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM comic_sources")
            .get() as any
        ).n,
      ).toBe(1);
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM comic_downloads")
            .get() as any
        ).n,
      ).toBe(1);
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM comic_bookmarks")
            .get() as any
        ).n,
      ).toBe(1);
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM comic_follows")
            .get() as any
        ).n,
      ).toBe(1);
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM comic_hub_items")
            .get() as any
        ).n,
      ).toBe(2);

      // Verify Novels relational tables (merged source-script + source + source-data, merged book + summary)
      const novelSource = unified.db
        .prepare(
          "SELECT id, has_script, has_settings, settings_json, runtime_data_json FROM novel_sources WHERE id = 'lightnovelshelf'",
        )
        .get() as any;
      expect(novelSource.has_script).toBe(1);
      expect(novelSource.has_settings).toBe(1);
      expect(JSON.parse(novelSource.settings_json).apiNode).toBe(
        "https://api.example.org",
      );
      expect(JSON.parse(novelSource.runtime_data_json).cursor).toBe("abc");

      const novelRow = unified.db
        .prepare(
          "SELECT title, author, has_details, summary_json, details_json FROM novels",
        )
        .get() as any;
      expect(novelRow.title).toBe("异世界转生冒险录");
      expect(novelRow.author).toBe("山田太郎");
      expect(novelRow.has_details).toBe(1);
      expect(novelRow.summary_json).toBeTruthy();
      expect(novelRow.details_json).toBeTruthy();

      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM novel_collections")
            .get() as any
        ).n,
      ).toBe(3); // shelf, history, following
      expect(
        (
          unified.db
            .prepare("SELECT COUNT(*) AS n FROM novel_downloads")
            .get() as any
        ).n,
      ).toBe(1);

      // Verify Music relational tables (state.json + music.sqlite + inline catalog)
      const playlist = unified.db
        .prepare("SELECT id, name FROM music_playlists WHERE id = 'pl-1'")
        .get() as any;
      expect(playlist).toMatchObject({ id: "pl-1", name: "深夜歌单" });
      const playlistItems = unified.db
        .prepare(
          "SELECT song_id, position FROM music_playlist_items WHERE playlist_id = 'pl-1' ORDER BY position ASC",
        )
        .all() as { song_id: string; position: number }[];
      expect(playlistItems).toEqual([
        { song_id: "online:netease:101", position: 0 },
        { song_id: "local-song-1", position: 1 },
      ]);

      const remoteTracks = unified.db
        .prepare("SELECT id, title, artist, favorite FROM music_remote_media ORDER BY id")
        .all() as any[];
      expect(remoteTracks).toHaveLength(2);
      expect(remoteTracks.map((t) => t.id)).toEqual([
        "online:netease:101",
        "online:qq:202",
      ]);

      // Migrated entities are automatically indexed in FTS5!
      expect(unified.search("星际漫游")).toHaveLength(1);
      expect(unified.search("异世界")).toHaveLength(1);
      expect(unified.search("周杰伦")).toHaveLength(1);
      expect(unified.search("逃跑计划")).toHaveLength(1);
    } finally {
      unified.close();
    }
  });

  it("is strictly idempotent and preserves newer unified data when re-opened or re-run", () => {
    const userDataDir = makeTempDir();
    seedLegacyComicDb(path.join(userDataDir, "comic-online.sqlite"));
    seedLegacyNovelsDb(path.join(userDataDir, "novel-online", "library.sqlite"));
    seedLegacyMusicFiles(path.join(userDataDir, "music"));

    const dbPath = path.join(userDataDir, UNIFIED_DB_FILENAME);
    const first = openUnifiedDatabase({ dbPath, userDataDir });
    // Mutate unified data to simulate newer user changes after migration.
    first.db
      .prepare("UPDATE comics SET title = ? WHERE comic_id = 'c-100'")
      .run("星际漫游指南·新版");
    first.db
      .prepare("UPDATE music_playlists SET name = ? WHERE id = 'pl-1'")
      .run("全新歌单名");
    const countsAfterFirst = {
      comics: (first.db.prepare("SELECT COUNT(*) AS n FROM comics").get() as any).n,
      novels: (first.db.prepare("SELECT COUNT(*) AS n FROM novels").get() as any).n,
      playlists: (
        first.db.prepare("SELECT COUNT(*) AS n FROM music_playlists").get() as any
      ).n,
      remoteMusic: (
        first.db
          .prepare("SELECT COUNT(*) AS n FROM music_remote_media")
          .get() as any
      ).n,
    };
    first.close();

    // Re-open unified DB (triggers autoMigrateLegacy a second time).
    const second = openUnifiedDatabase({ dbPath, userDataDir });
    try {
      expect(second.legacyMigrationReport!.backup).toBeNull();
      for (const src of second.legacyMigrationReport!.sources) {
        expect(src.status).toBe("already_migrated");
        expect(src.importedCount).toBe(0);
      }

      // Even if legacy_imports markers were manually cleared, INSERT OR IGNORE must not duplicate or clobber newer data!
      second.db.exec("DELETE FROM legacy_imports");
      const forced = second.migrateLegacy();
      expect(forced.sources.every((s) => s.status === "completed")).toBe(true);

      const comicTitle = (
        second.db
          .prepare("SELECT title FROM comics WHERE comic_id = 'c-100'")
          .get() as any
      ).title;
      const playlistName = (
        second.db
          .prepare("SELECT name FROM music_playlists WHERE id = 'pl-1'")
          .get() as any
      ).name;
      expect(comicTitle).toBe("星际漫游指南·新版");
      expect(playlistName).toBe("全新歌单名");

      expect(
        (second.db.prepare("SELECT COUNT(*) AS n FROM comics").get() as any).n,
      ).toBe(countsAfterFirst.comics);
      expect(
        (second.db.prepare("SELECT COUNT(*) AS n FROM novels").get() as any).n,
      ).toBe(countsAfterFirst.novels);
      expect(
        (
          second.db
            .prepare("SELECT COUNT(*) AS n FROM music_playlists")
            .get() as any
        ).n,
      ).toBe(countsAfterFirst.playlists);
      expect(
        (
          second.db
            .prepare("SELECT COUNT(*) AS n FROM music_remote_media")
            .get() as any
        ).n,
      ).toBe(countsAfterFirst.remoteMusic);
    } finally {
      second.close();
    }
  });

  it("handles missing and corrupt legacy files gracefully without blocking valid migrations", () => {
    const userDataDir = makeTempDir();
    // Corrupt JSON for music state
    fs.mkdirSync(path.join(userDataDir, "music"), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "music", "state.json"),
      "{not-valid-json",
      "utf8",
    );
    // Corrupt SQLite file for novels
    fs.mkdirSync(path.join(userDataDir, "novel-online"), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "novel-online", "library.sqlite"),
      "not a sqlite header at all",
      "utf8",
    );
    // Valid comic DB with one malformed JSON row alongside valid rows
    const comicPath = path.join(userDataDir, "comic-online.sqlite");
    seedLegacyComicDb(comicPath);
    const comicDb = new DatabaseSync(comicPath);
    comicDb
      .prepare("INSERT INTO records(kind, id, value) VALUES(?, ?, ?)")
      .run("comic", "bad-row", "{broken-json");
    comicDb.close();

    const unified = openUnifiedDatabase({
      dbPath: path.join(userDataDir, UNIFIED_DB_FILENAME),
      userDataDir,
    });
    try {
      const byKey = Object.fromEntries(
        unified.legacyMigrationReport!.sources.map((s) => [s.sourceKey, s]),
      );
      expect(byKey["comic-online"]!.status).toBe("completed");
      expect(byKey["comic-online"]!.skippedMalformedCount).toBe(1);
      expect(byKey["online-novels"]!.status).toBe("failed");
      expect(byKey["music-state"]!.status).toBe("failed");
      expect(byKey["music-sqlite"]!.status).toBe("skipped_missing");

      // Valid comic rows were still imported cleanly.
      expect(
        (unified.db.prepare("SELECT COUNT(*) AS n FROM comics").get() as any).n,
      ).toBe(1);
    } finally {
      unified.close();
    }
  });
});

describe("FTS5 unified search index", () => {
  it("supports insert, update, soft-delete tombstone, entity/source filtering, and CJK/English matching", () => {
    const unified = openUnifiedDatabase({
      dbPath: ":memory:",
      autoMigrateLegacy: false,
    });
    try {
      unified.upsertSearchDocument({
        entityType: "comic",
        entityId: "c-1",
        sourceId: "venera-a",
        title: "进击的巨人 Attack on Titan",
        author: "谏山创",
        tags: ["热血", "奇幻", "action"],
        description: "人类与巨人的生存之战",
      });
      unified.upsertSearchDocument({
        entityType: "novel",
        entityId: "n-1",
        sourceId: "lns",
        title: "无职转生 到了异世界就拿出真本事",
        author: "理不尽な孫の手",
        tags: ["异世界", "轻小说"],
        description: "异世界奇幻冒险故事",
      });

      // CJK substring / phrase search
      expect(unified.search("巨人").map((r) => r.entityId)).toEqual(["c-1"]);
      expect(unified.search("异世界").map((r) => r.entityId)).toEqual(["n-1"]);
      // Shared tag matches both, entityTypes narrows it down
      expect(unified.search("奇幻")).toHaveLength(2);
      expect(
        unified.search("奇幻", { entityTypes: ["novel"] }).map((r) => r.entityId),
      ).toEqual(["n-1"]);
      // English prefix search
      expect(unified.search("Atta").map((r) => r.entityId)).toEqual(["c-1"]);
      // Mixed CJK + English
      expect(unified.search("巨人 Titan").map((r) => r.entityId)).toEqual(["c-1"]);

      // Update replaces old FTS tokens cleanly
      unified.upsertSearchDocument({
        entityType: "comic",
        entityId: "c-1",
        sourceId: "venera-a",
        title: "海贼王 One Piece",
        author: "尾田荣一郎",
        tags: ["冒险"],
        description: "寻找大秘宝的航海旅程",
      });
      expect(unified.search("巨人")).toHaveLength(0);
      expect(unified.search("海贼王").map((r) => r.entityId)).toEqual(["c-1"]);

      // Delete tombstones search_documents and removes from search_fts
      unified.deleteSearchDocument("comic", "c-1");
      expect(unified.search("海贼王")).toHaveLength(0);
      const docRow = unified.db
        .prepare(
          "SELECT deleted_at FROM search_documents WHERE entity_type = 'comic' AND entity_id = 'c-1'",
        )
        .get() as { deleted_at: number | null };
      expect(docRow.deleted_at).toBeTypeOf("number");

      // Rebuilding FTS index skips tombstoned rows and preserves active rows
      const rebuilt = unified.rebuildSearchIndex();
      expect(rebuilt).toBe(1);
      expect(unified.search("海贼王")).toHaveLength(0);
      expect(unified.search("异世界")).toHaveLength(1);
    } finally {
      unified.close();
    }
  });

  it("safely escapes special FTS5 characters and operators without throwing", () => {
    const unified = openUnifiedDatabase({
      dbPath: ":memory:",
      autoMigrateLegacy: false,
    });
    try {
      unified.upsertSearchDocument({
        entityType: "novel",
        entityId: "n-special",
        sourceId: "s1",
        title: 'C++ Primer: "NOT OR AND" (Vol. 1)',
        description: "NEAR* syntax-test ^boost",
      });

      const trickyQueries = [
        "",
        "   ",
        '"""',
        "***---+++:::((()))^^^",
        'C++ "NOT" OR (AND) -foo:bar* ^NEAR/2',
        "title:Primer",
        '"unclosed quote',
        "a'b\"c\\d/e",
      ];
      for (const q of trickyQueries) {
        expect(() => unified.search(q)).not.toThrow();
      }
      expect(escapeFtsQuery("   ---***   ")).toBe("");
      expect(unified.search('C++ "Primer" (Vol 1)').map((r) => r.entityId)).toEqual([
        "n-special",
      ]);
      expect(unified.search("NOT OR AND").map((r) => r.entityId)).toEqual([
        "n-special",
      ]);

      // Verify FTS savepoints work safely inside outer transactions (both commit & rollback).
      unified.transaction(() => {
        unified.upsertSearchDocument({
          entityType: "novel",
          entityId: "n-tx-commit",
          sourceId: "s1",
          title: "事务提交测试",
        });
        expect(unified.rebuildSearchIndex()).toBe(2);
      });
      expect(unified.search("事务提交").map((r) => r.entityId)).toEqual([
        "n-tx-commit",
      ]);

      expect(() =>
        unified.transaction(() => {
          unified.upsertSearchDocument({
            entityType: "novel",
            entityId: "n-tx-rollback",
            sourceId: "s1",
            title: "事务回滚测试",
          });
          throw new Error("force rollback");
        }),
      ).toThrow("force rollback");
      expect(unified.search("事务回滚")).toHaveLength(0);
    } finally {
      unified.close();
    }
  });
});
