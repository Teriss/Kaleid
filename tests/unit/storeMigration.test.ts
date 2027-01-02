import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  UNIFIED_DB_FILENAME,
  closeSharedUnifiedDatabase,
  getOrOpenUnifiedDatabase,
} from "../../src/main/db";
import { MusicStore } from "../../src/main/musicStore";
import {
  OnlineComicStore,
  chapterKey as comicChapterKey,
  comicKey,
  digest,
} from "../../src/main/onlineComics/store";
import { NovelStore } from "../../src/main/onlineNovels/store";
import {
  bookKey,
  chapterKey as novelChapterKey,
} from "../../src/main/onlineNovels/types";
import type { MediaItem } from "../../src/shared/types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "kaleid-store-migration-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedLegacyUserData(userDataDir: string) {
  // 1. Legacy comic-online.sqlite
  const comicDb = new DatabaseSync(path.join(userDataDir, "comic-online.sqlite"));
  try {
    comicDb.exec(
      "CREATE TABLE records(kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id)); PRAGMA user_version = 1;",
    );
    const ins = comicDb.prepare("INSERT INTO records(kind, id, value) VALUES(?, ?, ?)");
    const ref = { sourceId: "comic-src", comicId: "c-1" };
    const cKey = comicKey(ref);
    const chKey = comicChapterKey({ ...ref, chapterId: "ep-1" });
    const hubRef = { kind: "online" as const, ...ref };
    const hubId = digest(JSON.stringify(hubRef));

    ins.run(
      "source",
      "comic-src",
      JSON.stringify({
        id: "comic-src",
        script: "class ComicSrc {}",
        url: "https://example.org/comic-src.js",
        hash: "h1",
        enabled: true,
        meta: { key: "comic-src", name: "测试漫源", version: "1.0.0" },
        secret: "c2VjcmV0",
      }),
    );
    ins.run(
      "comic",
      cKey,
      JSON.stringify({
        ref,
        details: {
          ...ref,
          title: "钢之炼金术师",
          subtitle: "Fullmetal Alchemist",
          cover: "media://comic/cover-fma",
          description: "等价交换的炼金术冒险",
          uploader: "荒川弘",
          tags: { theme: ["奇幻", "热血"] },
          chapters: [{ id: "ep-1", title: "第1话" }],
          hasChapters: true,
          hasThumbnailLoader: false,
          favorite: true,
        },
        favorite: true,
        opened: 1700010000000,
        lastChapterId: "ep-1",
      }),
    );
    ins.run("progress", chKey, JSON.stringify({ page: 7, comicOffset: 0.3, completed: false }));
    ins.run(
      "download",
      chKey,
      JSON.stringify({
        id: chKey,
        ...ref,
        chapterId: "ep-1",
        title: "第1话",
        comicTitle: "钢之炼金术师",
        state: "completed",
        done: 30,
        total: 30,
        createdAt: 1700010100000,
        directory: "C:/dl/fma/ep-1",
        pages: [{ file: "001.jpg", size: 500, hash: "p1" }],
      }),
    );
    ins.run("downloadCover", cKey, JSON.stringify("C:/dl/fma/cover.jpg"));
    ins.run("favoriteId", cKey, JSON.stringify("fav-99"));
    ins.run("hub:readLater", hubId, JSON.stringify({ ref: hubRef, addedAt: 1700010200000 }));
    ins.run(
      "follow",
      hubId,
      JSON.stringify({
        ref,
        addedAt: 1700010300000,
        baselineChapterIds: ["ep-1"],
        newChapterIds: ["ep-2"],
      }),
    );
    ins.run(
      "bookmark",
      "cbm-1",
      JSON.stringify({
        chapterKey: chKey,
        bookmark: { id: "cbm-1", page: 4, offset: 0.5, createdAt: 1700010400000 },
      }),
    );
    ins.run("preferences", "downloadDirectory", JSON.stringify("C:/dl/comics"));
  } finally {
    comicDb.close();
  }

  // 2. Legacy novel-online/library.sqlite (actual app userData layout)
  const novelDir = path.join(userDataDir, "novel-online");
  fs.mkdirSync(novelDir, { recursive: true });
  const novelDb = new DatabaseSync(path.join(novelDir, "library.sqlite"));
  try {
    novelDb.exec(
      "CREATE TABLE records(kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id)); PRAGMA user_version = 1;",
    );
    const ins = novelDb.prepare("INSERT INTO records(kind, id, value) VALUES(?, ?, ?)");
    const ref = { sourceId: "lns", novelId: "bk-7" };
    const bKey = bookKey(ref);
    const chKey = novelChapterKey({ ...ref, chapterId: "v1" });

    ins.run(
      "source-script",
      "lns",
      JSON.stringify({
        id: "lns",
        script: "class Lns extends NovelSource {}",
        url: "https://example.org/lns.js",
        hash: "nh1",
        meta: {
          apiVersion: 1,
          id: "lns",
          name: "测试书架",
          version: "1.0.0",
          url: "https://example.org/",
          capabilities: {
            search: true,
            latest: true,
            popular: true,
            login: [],
            exportEpub: false,
          },
          settings: {},
        },
        settings: { enabled: true },
      }),
    );
    ins.run("source", "lns", JSON.stringify({ enabled: true, apiNode: "https://node1.example.org" }));
    ins.run("source-data", "lns", JSON.stringify({ tokenEpoch: 2 }));
    ins.run(
      "summary",
      bKey,
      JSON.stringify({
        ...ref,
        title: "狼与香辛料",
        author: "支仓冻砂",
        description: "行商人与贤狼赫萝的旅途",
      }),
    );
    ins.run(
      "book",
      bKey,
      JSON.stringify({
        ...ref,
        title: "狼与香辛料",
        author: "支仓冻砂",
        description: "行商人与贤狼赫萝的旅途",
        chapters: [{ id: "v1", title: "第一卷", volume: "第一卷" }],
        openedAt: 1700020000000,
        lastChapterId: "v1",
      }),
    );
    ins.run("shelf", bKey, JSON.stringify(ref));
    ins.run("history", bKey, JSON.stringify(ref));
    ins.run(
      "following",
      bKey,
      JSON.stringify({ ...ref, baseline: ["v1"], newChapterIds: ["v2"] }),
    );
    ins.run(
      "progress",
      chKey,
      JSON.stringify({ progress: { cfi: "epubcfi(/6/2)", completed: false }, version: 1 }),
    );
    ins.run(
      "bookmark",
      "nbm-1",
      JSON.stringify({
        ...ref,
        chapterId: "v1",
        id: "nbm-1",
        title: "第一卷",
        progress: { cfi: "epubcfi(/6/4)" },
        createdAt: 1700020100000,
      }),
    );
    ins.run(
      "download",
      chKey,
      JSON.stringify({
        id: chKey,
        ...ref,
        chapterId: "v1",
        title: "第一卷",
        novelTitle: "狼与香辛料",
        state: "completed",
        createdAt: 1700020200000,
        size: 2048,
        directory: "C:/dl/novels/wolf",
        bundle: {
          file: "C:/dl/novels/wolf/v1.epub",
          hash: "bh1",
          version: 1,
          requiredFont: false,
          size: 2048,
        },
      }),
    );
    ins.run(
      "quote",
      "expired-quote",
      JSON.stringify({ ...ref, id: "expired-quote", title: "狼与香辛料", cost: 5, expiresAt: 1000 }),
    );
    ins.run("setting", "download-concurrency", JSON.stringify(4));
  } finally {
    novelDb.close();
  }

  // 3. Legacy music/state.json + music/music.sqlite
  const musicDir = path.join(userDataDir, "music");
  fs.mkdirSync(musicDir, { recursive: true });
  fs.writeFileSync(
    path.join(musicDir, "state.json"),
    JSON.stringify({
      session: { queueIds: ["online:netease:1"], currentId: "online:netease:1", position: 15 },
      playlists: [
        {
          id: "pl-migrated",
          name: "通勤列表",
          songIds: ["online:netease:1", "local:1"],
          createdAt: 1700030000000,
          updatedAt: 1700030000000,
        },
      ],
      ai: { provider: "openai", url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o" },
      "ai-key": "ZW5jLWFp",
      "mini:alwaysOnTop": false,
      migrationVersion: 1,
    }),
    "utf8",
  );
  const musicDb = new DatabaseSync(path.join(musicDir, "music.sqlite"));
  try {
    musicDb.exec(
      "CREATE TABLE remote_media(id TEXT PRIMARY KEY, data TEXT NOT NULL, favorite INTEGER NOT NULL DEFAULT 0, opened INTEGER);",
    );
    musicDb
      .prepare("INSERT INTO remote_media(id, data, favorite, opened) VALUES(?, ?, ?, ?)")
      .run(
        "online:netease:1",
        JSON.stringify({
          id: "online:netease:1",
          type: "music",
          title: "稻香",
          artist: "周杰伦",
          album: "魔杰座",
          sourceRef: { kind: "online", provider: "netease" },
        }),
        1,
        1700030500000,
      );
  } finally {
    musicDb.close();
  }
}

afterEach(() => {
  closeSharedUnifiedDatabase();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Upgraded unified stores integration against legacy fixtures", () => {
  it("migrates legacy userData on startup and supports full CRUD, relational queries, and FTS5 across comics, novels, and music", () => {
    const userDataDir = makeTempDir();
    seedLegacyUserData(userDataDir);

    const unified = getOrOpenUnifiedDatabase(userDataDir);
    expect(fs.existsSync(path.join(userDataDir, UNIFIED_DB_FILENAME))).toBe(true);
    expect(unified.legacyMigrationReport?.backup).not.toBeNull();
    expect(
      unified.legacyMigrationReport?.sources.every((s) => s.status === "completed"),
    ).toBe(true);

    const comicStore = new OnlineComicStore(unified);
    const novelStore = new NovelStore(unified);
    const musicStore = new MusicStore(unified);

    // ---- OnlineComicStore checks ----
    const cRef = { sourceId: "comic-src", comicId: "c-1" };
    const cKey = comicKey(cRef);
    const cChKey = comicChapterKey({ ...cRef, chapterId: "ep-1" });

    expect(comicStore.all("source")).toHaveLength(1);
    expect(comicStore.get("comic", cKey)?.details.title).toBe("钢之炼金术师");
    expect(comicStore.get("downloadCover", cKey)).toBe("C:/dl/fma/cover.jpg");
    expect(comicStore.get("favoriteId", cKey)).toBe("fav-99");
    expect(comicStore.get("preferences", "downloadDirectory")).toBe("C:/dl/comics");
    expect(comicStore.listLibraryComics("shelf")).toHaveLength(1);
    expect(comicStore.listLibraryComics("history")).toHaveLength(1);
    expect(comicStore.listLibraryComics("downloads")).toHaveLength(1);
    expect(comicStore.listHubItems("readLater")).toHaveLength(1);
    expect(comicStore.listFollows()).toHaveLength(1);
    expect(comicStore.listBookmarksForChapter(cChKey)).toHaveLength(1);
    expect(comicStore.listCompletedDownloadIdsForComic(cKey).has(cChKey)).toBe(true);
    expect(comicStore.searchComics("炼金术")).toHaveLength(1);

    // Write & query new comic + progress + clearHistory + soft-delete
    const cRef2 = { sourceId: "comic-src", comicId: "c-2" };
    const cKey2 = comicKey(cRef2);
    comicStore.set("comic", cKey2, {
      ref: cRef2,
      details: {
        ...cRef2,
        title: "葬送的芙莉莲",
        cover: "media://comic/frieren",
        chapters: [{ id: "ep-1", title: "冒险的终点" }],
        hasChapters: true,
        hasThumbnailLoader: false,
        favorite: false,
      },
      favorite: false,
      opened: 1700090000000,
    });
    comicStore.setProgressForChapter(
      { ...cRef2, chapterId: "ep-1" },
      { page: 2, comicOffset: 0.1, completed: true },
    );
    expect(comicStore.searchComics("芙莉莲").map((r) => r.entityId)).toEqual([cKey2]);
    expect(comicStore.listLibraryComics("history").map((c) => c.ref.comicId)).toEqual([
      "c-2",
      "c-1",
    ]);
    comicStore.clearHistory(cRef);
    expect(comicStore.listLibraryComics("history").map((c) => c.ref.comicId)).toEqual([
      "c-2",
    ]);
    comicStore.delete("comic", cKey2);
    expect(comicStore.get("comic", cKey2)).toBeUndefined();
    expect(comicStore.searchComics("芙莉莲")).toHaveLength(0);

    // ---- NovelStore checks ----
    const nRef = { sourceId: "lns", novelId: "bk-7" };
    const nKey = bookKey(nRef);
    const nChKey = novelChapterKey({ ...nRef, chapterId: "v1" });

    expect(novelStore.all("source-script")).toHaveLength(1);
    expect(novelStore.get<any>("source", "lns")?.apiNode).toBe(
      "https://node1.example.org",
    );
    expect(novelStore.get<any>("source-data", "lns")?.tokenEpoch).toBe(2);
    expect(novelStore.get<number>("setting", "download-concurrency")).toBe(4);
    expect(novelStore.listLibraryNovels("shelf")).toHaveLength(1);
    expect(novelStore.listLibraryNovels("shelf")[0]?.favorite).toBe(true);
    expect(novelStore.listLibraryNovels("downloads")).toHaveLength(1);
    expect(novelStore.listBookmarksForBook(nKey)).toHaveLength(1);
    expect(novelStore.listCompletedDownloadIdsForBook(nKey).has(nChKey)).toBe(true);
    expect(novelStore.searchNovels("香辛料")).toHaveLength(1);

    novelStore.deleteExpiredQuotes();
    expect(novelStore.get("quote", "expired-quote")).toBeUndefined();

    // Write new novel & verify FTS + clearHistory + progress
    const nRef2 = { sourceId: "lns", novelId: "bk-8" };
    const nKey2 = bookKey(nRef2);
    novelStore.set("book", nKey2, {
      ...nRef2,
      title: "86 不存在的战区",
      author: "安里アサト",
      chapters: [{ id: "c1", title: "序章", volume: "第一卷" }],
      openedAt: 1700095000000,
    });
    novelStore.set("history", nKey2, nRef2);
    novelStore.setProgressForChapter(
      { ...nRef2, chapterId: "c1" },
      { progress: { cfi: "epubcfi(/6/6)", completed: true }, version: 2 },
    );
    expect(novelStore.searchNovels("战区").map((r) => r.entityId)).toEqual([nKey2]);
    novelStore.clearHistory(nRef);
    expect(novelStore.listLibraryNovels("history").map((n) => n.novelId)).toEqual([
      "bk-8",
    ]);
    novelStore.set("cache", nChKey, {
      file: "C:/cache/v1.epub",
      hash: "h",
      version: 1,
      requiredFont: false,
      size: 123,
    });
    expect(novelStore.get("cache", nChKey)).toBeDefined();
    novelStore.clear("cache");
    expect(novelStore.get("cache", nChKey)).toBeUndefined();

    // Uninstalling a novel source soft-deletes source-script, source, and clears source-data
    // without leaking runtime_data_json across reinstall of the same source ID.
    novelStore.delete("source-script", "lns");
    novelStore.delete("source", "lns");
    novelStore.delete("source-data", "lns");
    expect(novelStore.all("source-script")).toHaveLength(0);
    expect(novelStore.get("source", "lns")).toBeUndefined();
    expect(novelStore.get("source-data", "lns")).toBeUndefined();

    // Reinstalling the same source ID must start with clean empty runtime_data_json & settings
    novelStore.set("source-script", "lns", {
      id: "lns",
      script: "class LnsV2 extends NovelSource {}",
      url: "https://example.org/lns-v2.js",
      hash: "nh2",
      meta: {
        apiVersion: 1,
        id: "lns",
        name: "测试书架 v2",
        version: "2.0.0",
        url: "https://example.org/",
        capabilities: {
          search: true,
          latest: true,
          popular: true,
          login: [],
          exportEpub: false,
        },
        settings: {},
      },
      settings: { enabled: true },
    });
    expect(novelStore.get("source-data", "lns")).toEqual({});
    expect(novelStore.get("source", "lns")).toBeUndefined();

    // Book/summary tombstone hygiene: deleting book clears last_chapter_id; deleting both clears opened_at
    novelStore.delete("book", nKey);
    const afterBookDelete = unified.db
      .prepare(
        "SELECT has_details, last_chapter_id, deleted_at FROM novels WHERE book_key = ?",
      )
      .get(nKey) as {
      has_details: number;
      last_chapter_id: string | null;
      deleted_at: number | null;
    };
    expect(afterBookDelete.has_details).toBe(0);
    expect(afterBookDelete.last_chapter_id).toBeNull();
    expect(afterBookDelete.deleted_at).toBeNull(); // summary still active

    novelStore.delete("summary", nKey);
    const afterBothDelete = unified.db
      .prepare(
        "SELECT opened_at, last_chapter_id, deleted_at FROM novels WHERE book_key = ?",
      )
      .get(nKey) as {
      opened_at: number | null;
      last_chapter_id: string | null;
      deleted_at: number | null;
    };
    expect(afterBothDelete.opened_at).toBeNull();
    expect(afterBothDelete.last_chapter_id).toBeNull();
    expect(afterBothDelete.deleted_at).toBeTypeOf("number");
    expect(novelStore.searchNovels("香辛料")).toHaveLength(0);

    // ---- MusicStore checks ----
    const kv = musicStore.asKvStore();
    expect(kv.get("mini:alwaysOnTop")).toBe(false);
    expect(kv.get("ai")?.model).toBe("gpt-4o");
    kv.set("QQ_API_AUTH_SESSION_V1", "ZW5jLXFx");
    expect(kv.get("QQ_API_AUTH_SESSION_V1")).toBe("ZW5jLXFx");

    expect(musicStore.listPlaylists()).toHaveLength(1);
    expect(musicStore.listPlaylists()[0]?.name).toBe("通勤列表");
    const createdPl = musicStore.savePlaylist({
      name: "  工作专注  ",
      songIds: ["online:netease:1", "online:netease:2", "online:netease:1"],
    });
    expect(createdPl.name).toBe("工作专注");
    expect(createdPl.songIds).toEqual(["online:netease:1", "online:netease:2"]);

    const updatedPl = musicStore.savePlaylist({
      id: createdPl.id,
      name: "工作专注 Pro",
      songIds: ["online:netease:2"],
    });
    expect(updatedPl.createdAt).toBe(createdPl.createdAt);
    expect(updatedPl.songIds).toEqual(["online:netease:2"]);

    musicStore.deletePlaylist("pl-migrated");
    expect(musicStore.listPlaylists().map((p) => p.id)).toEqual([createdPl.id]);

    // Remote media catalog + conflict preservation + special queries + FTS
    const newTrack: MediaItem = {
      id: "online:qq:99",
      type: "music",
      title: "夜曲",
      artist: "周杰伦",
      album: "十一月的萧邦",
      path: "",
      folder: "",
      ext: "mp3",
      size: 0,
      modifiedAt: 0,
      addedAt: 0,
      favorite: false,
      missing: false,
      libraryIds: [],
      sourceRef: { kind: "online", provider: "qq" } as any,
    };
    const updatedMigratedTrack: MediaItem = {
      ...newTrack,
      id: "online:netease:1",
      title: "稻香 (Remastered)",
      album: "魔杰座",
      favorite: false, // Existing favorite=1 in DB must be preserved on catalog upsert!
      sourceRef: { kind: "online", provider: "netease" } as any,
    };
    musicStore.saveRemoteItems([newTrack, updatedMigratedTrack]);
    const refreshed = musicStore.getRemoteItem("online:netease:1")!;
    expect(refreshed.title).toBe("稻香 (Remastered)");
    expect(refreshed.favorite).toBe(true);
    expect(refreshed.lastOpened).toBe(1700030500000);

    musicStore.setRemoteFavorite("online:qq:99", true);
    musicStore.markRemoteOpened("online:qq:99", 1700099000000);
    const favs = musicStore.querySpecial("favorites", 0, 10);
    expect(favs.total).toBe(2);
    expect(favs.items.map((t) => t.id)).toEqual([
      "online:qq:99",
      "online:netease:1",
    ]);
    expect(musicStore.searchMusic("萧邦").map((r) => r.entityId)).toEqual([
      "online:qq:99",
    ]);
    expect(musicStore.clearRecent("online:qq:99")).toBe(1);
    expect(musicStore.querySpecial("recent", 0, 10).items.map((t) => t.id)).toEqual([
      "online:netease:1",
    ]);

    // Closing non-owning stores must leave the shared UnifiedDatabase open.
    comicStore.close();
    novelStore.close();
    musicStore.close();
    expect(unified.isClosed).toBe(false);

    // ---- Restart persistence & idempotency check ----
    closeSharedUnifiedDatabase();
    const reopened = getOrOpenUnifiedDatabase(userDataDir);
    expect(
      reopened.legacyMigrationReport?.sources.every(
        (s) => s.status === "already_migrated",
      ),
    ).toBe(true);

    const comicStore2 = new OnlineComicStore(reopened);
    const novelStore2 = new NovelStore(reopened);
    const musicStore2 = new MusicStore(reopened);

    expect(comicStore2.get("comic", cKey2)).toBeUndefined();
    expect(comicStore2.get("comic", cKey)?.details.title).toBe("钢之炼金术师");
    expect(novelStore2.searchNovels("战区")).toHaveLength(1);
    expect(musicStore2.listPlaylists().map((p) => p.name)).toEqual(["工作专注 Pro"]);
    expect(musicStore2.getRemoteItem("online:netease:1")?.title).toBe(
      "稻香 (Remastered)",
    );
  });
});
