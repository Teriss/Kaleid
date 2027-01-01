import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeStoredSettings } from "../../shared/readerSettings";
import type {
  MediaItem,
  MediaQuery,
  MediaType,
  MusicPlaylist,
  MusicSession,
} from "../../shared/types";
import { videoPreferences } from "../../shared/video";
import { isWithin, naturalSort, normalized } from "../core";
import { matchingSubtitles } from "../videoFiles";
import type { LibraryDbContext } from "./db";
import type { FolderService } from "./folders";
import { cleanMusicText } from "./musicMetadata";

export function createQueryService(
  ctx: LibraryDbContext,
  folders: FolderService,
) {
  function query(q: MediaQuery) {
    if (q.browse) return folders.browse(q);
    const where = [
      "m.missing=0",
      "EXISTS(SELECT 1 FROM memberships x WHERE x.mediaId=m.id)",
    ];
    const params: any[] = [];
    if (q.libraryId) {
      where.push(
        "EXISTS(SELECT 1 FROM memberships x WHERE x.mediaId=m.id AND x.libraryId=?)",
      );
      params.push(q.libraryId);
    }
    if (q.type) {
      where.push("m.type=?");
      params.push(q.type);
    }
    if (q.favorite) where.push("m.favorite=1");
    if (q.recent) where.push("m.lastOpened IS NOT NULL");
    if (q.folder) {
      where.push("m.folder=?");
      params.push(normalized(q.folder));
    }
    if (q.search?.trim()) {
      where.push("(m.title LIKE ? ESCAPE '\\' OR m.metadata LIKE ? ESCAPE '\\')");
      const pattern = `%${q.search.trim().replace(/[\\%_]/g, "\\$&")}%`;
      params.push(pattern, pattern);
    }
    const clause = where.join(" AND ");
    const total = (
      ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM media m WHERE ${clause}`)
        .get(...params) as any
    ).n;
    const order =
      q.sort === "name"
        ? "m.title COLLATE NOCASE ASC"
        : q.sort === "recent" || q.recent
          ? "m.lastOpened DESC"
          : "m.addedAt DESC";
    const rows = ctx.db
      .prepare(
        `SELECT m.* FROM media m WHERE ${clause} ORDER BY ${order},m.id LIMIT ? OFFSET ?`,
      )
      .all(
        ...params,
        Math.min(200, Math.max(1, q.limit ?? 80)),
        Math.max(0, q.offset ?? 0),
      );
    const anchorIndex = q.anchorId
      ? (
          ctx.db
            .prepare(
              `SELECT position FROM (SELECT m.id, ROW_NUMBER() OVER (ORDER BY ${order},m.id)-1 AS position FROM media m WHERE ${clause}) WHERE id=?`,
            )
            .get(...params, q.anchorId) as { position: number } | undefined
        )?.position
      : undefined;
    return { total, items: rows.map(ctx.rowItem), anchorIndex };
  }

  function musicQueueIds(q: MediaQuery) {
    const queryValue = { ...q, type: "music" as const, browse: false };
    const first = query({ ...queryValue, offset: 0, limit: 1 });
    if (first.total > 100000) throw new Error("音乐队列最多支持 100000 首");
    const ids: string[] = [];
    for (let offset = 0; offset < first.total; offset += 200)
      ids.push(
        ...query({ ...queryValue, offset, limit: 200 }).items.map(
          (entry) => entry.id,
        ),
      );
    return ids;
  }

  function layoutMetrics(q: MediaQuery) {
    const total = query({ ...q, offset: 0, limit: 1 }).total;
    if (total > 200000)
      throw new Error("条目数量过大，无法为该布局建立尺寸索引");
    const result: { id: string; aspect: number }[] = [];
    for (let offset = 0; offset < total; offset += 200) {
      for (const entry of query({ ...q, offset, limit: 200 }).items) {
        const metadata = entry as MediaItem & {
          width?: number;
          height?: number;
        };
        const measured =
          metadata.width && metadata.height
            ? metadata.width / metadata.height
            : entry.type === "video"
              ? 16 / 9
              : entry.type === "novel" || entry.type === "comic"
                ? 0.72
                : 1;
        result.push({
          id: entry.id,
          aspect: Math.max(0.25, Math.min(4, measured)),
        });
      }
    }
    return result;
  }

  function musicPlaylists(): MusicPlaylist[] {
    return (
      ctx.db
        .prepare(
          "SELECT * FROM music_playlists ORDER BY updatedAt DESC,name COLLATE NOCASE",
        )
        .all() as any[]
    ).map((row) => ({
      ...row,
      songIds: (
        ctx.db
          .prepare(
            "SELECT mediaId FROM music_playlist_tracks WHERE playlistId=? ORDER BY position,mediaId",
          )
          .all(row.id) as any[]
      ).map((track) => track.mediaId),
    }));
  }

  return {
    backupMusicDatabase: async () => {
      const directory = path.join(ctx.dataDir, "backups");
      await fs.mkdir(directory, { recursive: true });
      const target = path.join(directory, `pre-folia-${Date.now()}.sqlite`);
      ctx.db.prepare("VACUUM INTO ?").run(target);
      return target;
    },
    statistics: () => {
      const counts: Record<MediaType, number> = {
        image: 0,
        music: 0,
        video: 0,
        novel: 0,
        comic: 0,
      };
      for (const row of ctx.db
        .prepare(
          "SELECT type,COUNT(*) AS n FROM media m WHERE EXISTS(SELECT 1 FROM memberships s WHERE s.mediaId=m.id) GROUP BY type",
        )
        .all() as any[])
        counts[row.type as MediaType] = row.n;
      return counts;
    },
    videoFile: async (id: string) => {
      const value = ctx.item(id);
      if (value.type !== "video" || value.kind) throw new Error("不是视频文件");
      return { item: value, path: await ctx.authorizedFile(value) };
    },
    videoSubtitles: async (id: string) => {
      const value = ctx.item(id);
      if (value.type !== "video") throw new Error("不是视频文件");
      const file = await ctx.authorizedFile(value);
      const roots = value.libraryIds.flatMap((libId) => ctx.library(libId).roots);
      return matchingSubtitles(file, async (candidate) => {
        try {
          const resolved = await fs.realpath(candidate);
          return (
            roots.some((root) => isWithin(root, resolved)) &&
            (await fs.stat(resolved)).isFile()
          );
        } catch {
          return false;
        }
      });
    },
    videoPreferences: () => videoPreferences(ctx.preference("video-preferences")),
    saveVideoPreferences: (input: unknown) =>
      ctx.savePreference("video-preferences", videoPreferences(input as any)),
    videoQueue: (id: string, sort: string) => {
      const value = ctx.item(id);
      if (value.type !== "video") throw new Error("不是视频文件");
      const rows = ctx.db
        .prepare(
          "SELECT * FROM media WHERE type='video' AND folder=? AND missing=0",
        )
        .all(value.folder)
        .map(ctx.rowItem);
      rows.sort((a, b) =>
        sort === "added"
          ? b.addedAt - a.addedAt || naturalSort(a.title, b.title)
          : sort === "recent"
            ? (b.lastOpened ?? 0) - (a.lastOpened ?? 0) ||
              naturalSort(a.title, b.title)
            : naturalSort(a.title, b.title),
      );
      return rows;
    },
    query: (q: MediaQuery) => ({ ...query(q), version: folders.getIndexVersion() }),
    layoutMetrics,
    musicQueueIds,
    musicItems: (ids: string[]) => {
      if (!Array.isArray(ids) || ids.length > 1000)
        throw new Error("无效的音乐条目列表");
      return folders
        .resolveIds(ids)
        .filter(
          (target) =>
            target.kind === "media" &&
            target.type === "music" &&
            !target.missing,
        )
        .map((target) => ctx.item(target.id));
    },
    musicSession: () => {
      ctx.db
        .prepare(
          "UPDATE media SET progress=NULL WHERE type='music' AND progress IS NOT NULL",
        )
        .run();
      const value = ctx.preference("music-session") as MusicSession | undefined;
      if (!value || !Array.isArray(value.queueIds)) return null;
      const queueIds = [...new Set(value.queueIds)]
        .slice(0, 100000)
        .filter((id) => {
          const row = ctx.db
            .prepare("SELECT type,missing FROM media WHERE id=?")
            .get(id) as any;
          return row?.type === "music" && !row.missing;
        });
      const track = value.trackId
        ? (ctx.db
            .prepare("SELECT type,missing FROM media WHERE id=?")
            .get(value.trackId) as any)
        : undefined;
      return {
        origin:
          value.origin?.trackId === value.trackId ? value.origin : undefined,
        trackId:
          track?.type === "music" && !track.missing ? value.trackId : undefined,
        queueIds,
        position: 0,
        volume: Math.max(0, Math.min(1, Number(value.volume) || 0)),
        muted: Boolean(value.muted),
        repeat: ["off", "all", "one"].includes(value.repeat)
          ? value.repeat
          : "off",
        order: value.order === "shuffle" ? "shuffle" : "sequential",
      } satisfies MusicSession;
    },
    saveMusicSession: (input: MusicSession) => {
      if (
        !input ||
        !Array.isArray(input.queueIds) ||
        input.queueIds.length > 100000
      )
        throw new Error("无效的播放会话");
      const ids = [...new Set(input.queueIds)].filter((id) => {
        const row = ctx.db
          .prepare("SELECT type,missing FROM media WHERE id=?")
          .get(id) as any;
        return row?.type === "music" && !row.missing;
      });
      const trackId = ids.includes(input.trackId ?? "")
        ? input.trackId
        : undefined;
      ctx.savePreference("music-session", {
        origin: input.origin?.trackId === trackId ? input.origin : undefined,
        trackId,
        queueIds: ids,
        position: 0,
        volume: Math.max(0, Math.min(1, Number(input.volume) || 0)),
        muted: Boolean(input.muted),
        repeat: ["off", "all", "one"].includes(input.repeat)
          ? input.repeat
          : "off",
        order: input.order === "shuffle" ? "shuffle" : "sequential",
      } satisfies MusicSession);
    },
    musicPlaylists,
    saveMusicPlaylist: (input: MusicPlaylist) => {
      if (
        !input ||
        !Array.isArray(input.songIds) ||
        input.songIds.length > 100000
      )
        throw new Error("无效的歌单");
      const id = cleanMusicText(input.id, 80) || randomUUID();
      const name = cleanMusicText(input.name, 80);
      if (!name) throw new Error("歌单名称不能为空");
      const now = Date.now();
      const createdAt = Number(input.createdAt) || now;
      const ids = [...new Set(input.songIds)].filter((mediaId) => {
        const row = ctx.db
          .prepare("SELECT type,missing FROM media WHERE id=?")
          .get(mediaId) as any;
        return row?.type === "music" && !row.missing;
      });
      ctx.db.exec("BEGIN IMMEDIATE");
      try {
        ctx.db
          .prepare(
            "INSERT INTO music_playlists(id,name,createdAt,updatedAt) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,updatedAt=excluded.updatedAt",
          )
          .run(id, name, createdAt, now);
        ctx.db
          .prepare("DELETE FROM music_playlist_tracks WHERE playlistId=?")
          .run(id);
        const insert = ctx.db.prepare(
          "INSERT INTO music_playlist_tracks(playlistId,mediaId,position) VALUES(?,?,?)",
        );
        ids.forEach((mediaId, position) => insert.run(id, mediaId, position));
        ctx.db.exec("COMMIT");
      } catch (error) {
        ctx.db.exec("ROLLBACK");
        throw error;
      }
    },
    deleteMusicPlaylist: (id: string) => {
      ctx.db.prepare("DELETE FROM music_playlists WHERE id=?").run(id);
    },
    favorite: (id: string, value: boolean) =>
      ctx.db
        .prepare("UPDATE media SET favorite=? WHERE id=?")
        .run(value ? 1 : 0, id) && undefined,
    clearRecent: (id?: string) => {
      if (id !== undefined && !/^[a-f0-9]{32}$/.test(id))
        throw new Error("无效的媒体标识");
      return Number(
        ctx.db
          .prepare(
            `UPDATE media SET lastOpened=NULL WHERE lastOpened IS NOT NULL${id ? " AND id=?" : ""}`,
          )
          .run(...(id ? [id] : [])).changes,
      );
    },
    opened: (id: string) =>
      ctx.db
        .prepare("UPDATE media SET lastOpened=? WHERE id=?")
        .run(Date.now(), id) && undefined,
    saveProgress: (id: string, progress: unknown) => {
      const result = ctx.db
        .prepare("UPDATE media SET progress=? WHERE id=? AND type<>'music'")
        .run(JSON.stringify(progress), id);
      if (result.changes && ctx.item(id).type === "video")
        ctx.publishIndexChange([id]);
    },
    setVideoCover: async (id: string, data: string) => {
      const media = ctx.item(id);
      if (
        media.type !== "video" ||
        !/^data:image\/(jpeg|png);base64,/.test(data) ||
        data.length > 3 * 1024 * 1024
      )
        throw new Error("无效封面");
      const cover = await ctx.thumbnail(
        Buffer.from(data.split(",")[1], "base64"),
        id,
      );
      const metadata = JSON.parse(
        (ctx.db.prepare("SELECT metadata FROM media WHERE id=?").get(id) as any)
          .metadata,
      );
      metadata.resourceVersion = Date.now();
      ctx.db
        .prepare("UPDATE media SET cover=?,metadata=? WHERE id=?")
        .run(cover, JSON.stringify(metadata), id);
      ctx.publishIndexChange([id]);
    },
    settings: () => {
      const stored = ctx.preference("settings") ?? {};
      const settings = normalizeStoredSettings(stored);
      if (JSON.stringify(stored) !== JSON.stringify(settings))
        ctx.savePreference("settings", settings);
      return settings;
    },
    saveSettings: (settings: unknown) => {
      ctx.savePreference("settings", settings);
    },
  };
}
