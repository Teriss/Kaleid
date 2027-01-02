import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MediaItem } from "../shared/types";
import {
  UnifiedDatabase,
  openUnifiedDatabase,
  type FtsSearchResult,
} from "./db";

export interface StoredMusicPlaylist {
  id: string;
  name: string;
  songIds: string[];
  createdAt: number;
  updatedAt: number;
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

/**
 * Relational persistence layer for music playback state, playlists, credentials/settings,
 * and remote music catalog backed by the unified SQLite database.
 */
export class MusicStore {
  readonly unified: UnifiedDatabase;
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(target: UnifiedDatabase | string) {
    if (target instanceof UnifiedDatabase) {
      this.unified = target;
      this.ownsDb = false;
    } else {
      this.unified = openUnifiedDatabase({
        dbPath: target,
        autoMigrateLegacy: false,
      });
      this.ownsDb = true;
    }
    this.db = this.unified.db;
  }

  // ============================================================
  // State KV (compatible with electron-store interface for vendor/folia CJS bridges)
  // ============================================================

  get<T = any>(key: string): T | undefined {
    if (key === "playlists") {
      return this.listPlaylists() as T;
    }
    const row = this.db
      .prepare(
        "SELECT value_json FROM music_state WHERE key = ? AND deleted_at IS NULL",
      )
      .get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  set(key: string, value: unknown): void {
    if (key === "playlists" && Array.isArray(value)) {
      this.replacePlaylists(value as StoredMusicPlaylist[]);
      return;
    }
    if (value === undefined) {
      this.delete(key);
      return;
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO music_state (key, value_json, updated_at, deleted_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      )
      .run(key, JSON.stringify(value), now);
  }

  delete(key: string): void {
    const now = Date.now();
    if (key === "playlists") {
      this.unified.transaction(() => {
        this.db
          .prepare(
            "UPDATE music_playlists SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
          )
          .run(now, now);
        this.db
          .prepare(
            "UPDATE music_playlist_items SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
          )
          .run(now, now);
      });
      return;
    }
    this.db
      .prepare(
        "UPDATE music_state SET deleted_at = ?, updated_at = ? WHERE key = ? AND deleted_at IS NULL",
      )
      .run(now, now, key);
  }

  /** Electron-store compatible facade passed to vendor/folia CJS repositories. */
  asKvStore() {
    return {
      get: (key: string) => this.get(key),
      set: (key: string, value: unknown) => this.set(key, value),
      delete: (key: string) => this.delete(key),
    };
  }

  // ============================================================
  // Normalized Playlists
  // ============================================================

  hasPlaylistsInitialized(): boolean {
    if (this.get<boolean>("playlistsInitialized")) return true;
    const row = this.db
      .prepare("SELECT 1 FROM music_playlists WHERE deleted_at IS NULL LIMIT 1")
      .get();
    return Boolean(row);
  }

  listPlaylists(): StoredMusicPlaylist[] {
    const playlists = this.db
      .prepare(
        `SELECT id, name, created_at, updated_at
         FROM music_playlists
         WHERE deleted_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as {
      id: string;
      name: string;
      created_at: number;
      updated_at: number;
    }[];

    if (playlists.length === 0) return [];

    const items = this.db
      .prepare(
        `SELECT playlist_id, song_id
         FROM music_playlist_items
         WHERE deleted_at IS NULL
         ORDER BY playlist_id ASC, position ASC`,
      )
      .all() as { playlist_id: string; song_id: string }[];

    const byPlaylist = new Map<string, string[]>();
    for (const item of items) {
      let list = byPlaylist.get(item.playlist_id);
      if (!list) {
        list = [];
        byPlaylist.set(item.playlist_id, list);
      }
      list.push(item.song_id);
    }

    return playlists.map((p) => ({
      id: p.id,
      name: p.name,
      songIds: byPlaylist.get(p.id) ?? [],
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));
  }

  savePlaylist(input: {
    id?: string;
    name: string;
    songIds: string[];
  }): StoredMusicPlaylist {
    const now = Date.now();
    const existing = input.id
      ? (this.db
          .prepare(
            "SELECT id, created_at FROM music_playlists WHERE id = ? AND deleted_at IS NULL",
          )
          .get(input.id) as { id: string; created_at: number } | undefined)
      : undefined;

    const saved: StoredMusicPlaylist = {
      id: existing?.id ?? randomUUID(),
      name: input.name.trim().slice(0, 100),
      songIds: [...new Set(input.songIds)],
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    };

    this.unified.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO music_playlists (id, name, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
        )
        .run(saved.id, saved.name, saved.createdAt, saved.updatedAt);

      this.db
        .prepare(
          "UPDATE music_playlist_items SET deleted_at = ?, updated_at = ? WHERE playlist_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, saved.id);

      const upsertItem = this.db.prepare(
        `INSERT INTO music_playlist_items (playlist_id, song_id, position, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(playlist_id, song_id) DO UPDATE SET
           position = excluded.position,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      );
      for (let i = 0; i < saved.songIds.length; i++) {
        upsertItem.run(saved.id, saved.songIds[i]!, i, now);
      }

      this.set("playlistsInitialized", true);
    });

    return saved;
  }

  replacePlaylists(playlists: StoredMusicPlaylist[]): void {
    const now = Date.now();
    this.unified.transaction(() => {
      this.db
        .prepare(
          "UPDATE music_playlists SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
        )
        .run(now, now);
      this.db
        .prepare(
          "UPDATE music_playlist_items SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL",
        )
        .run(now, now);

      const upsertPlaylist = this.db.prepare(
        `INSERT INTO music_playlists (id, name, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      );
      const upsertItem = this.db.prepare(
        `INSERT INTO music_playlist_items (playlist_id, song_id, position, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(playlist_id, song_id) DO UPDATE SET
           position = excluded.position,
           updated_at = excluded.updated_at,
           deleted_at = NULL`,
      );

      for (const playlist of playlists) {
        const id = playlist.id || randomUUID();
        upsertPlaylist.run(
          id,
          String(playlist.name ?? ""),
          Number(playlist.createdAt ?? now),
          Number(playlist.updatedAt ?? now),
        );
        const songIds = [...new Set((playlist.songIds ?? []).map(String))];
        for (let i = 0; i < songIds.length; i++) {
          upsertItem.run(id, songIds[i]!, i, now);
        }
      }

      this.set("playlistsInitialized", true);
    });
  }

  deletePlaylist(id: string): void {
    const now = Date.now();
    this.unified.transaction(() => {
      this.db
        .prepare(
          "UPDATE music_playlists SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
      this.db
        .prepare(
          "UPDATE music_playlist_items SET deleted_at = ?, updated_at = ? WHERE playlist_id = ? AND deleted_at IS NULL",
        )
        .run(now, now, id);
    });
  }

  // ============================================================
  // Remote Music Catalog
  // ============================================================

  getRemoteItem(id: string): MediaItem | undefined {
    const row = this.db
      .prepare(
        `SELECT data_json, favorite, opened_at
         FROM music_remote_media
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(id) as
      | { data_json: string; favorite: number; opened_at: number | null }
      | undefined;
    if (!row) return undefined;
    return {
      ...JSON.parse(row.data_json),
      favorite: Boolean(row.favorite),
      lastOpened: row.opened_at ?? undefined,
    };
  }

  getRemoteItems(ids: string[]): MediaItem[] {
    const sliced = ids.slice(0, 1000);
    if (sliced.length === 0) return [];
    const uniqueIds = [...new Set(sliced)];
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, data_json, favorite, opened_at
         FROM music_remote_media
         WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      )
      .all(...uniqueIds) as {
      id: string;
      data_json: string;
      favorite: number;
      opened_at: number | null;
    }[];

    const byId = new Map<string, MediaItem>();
    for (const row of rows) {
      byId.set(row.id, {
        ...JSON.parse(row.data_json),
        favorite: Boolean(row.favorite),
        lastOpened: row.opened_at ?? undefined,
      });
    }
    return sliced
      .map((id) => byId.get(id))
      .filter((item): item is MediaItem => Boolean(item));
  }

  saveRemoteItems(items: MediaItem[]): void {
    const now = Date.now();
    this.unified.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO music_remote_media (
          id, provider, title, artist, album, data_json, favorite, opened_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider,
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          data_json = excluded.data_json,
          updated_at = excluded.updated_at,
          deleted_at = NULL`,
      );
      for (const item of items) {
        if (!item.sourceRef || item.sourceRef.kind === "local") continue;
        const sanitized = {
          ...item,
          remoteAudio: undefined,
          remoteCover: undefined,
        };
        const provider = inferMusicProvider(item.id, sanitized);
        const title = String(item.title ?? "");
        const artist = String(item.artist ?? "");
        const album = String(item.album ?? "");
        stmt.run(
          item.id,
          provider,
          title,
          artist,
          album,
          JSON.stringify(sanitized),
          Number(Boolean(item.favorite)),
          item.lastOpened ?? null,
          now,
        );
        this.unified.upsertSearchDocument({
          entityType: "music",
          entityId: item.id,
          sourceId: provider,
          title,
          subtitle: album,
          author: artist,
          updatedAt: now,
        });
      }
    });
  }

  setRemoteFavorite(id: string, favorite: boolean): void {
    this.db
      .prepare(
        `UPDATE music_remote_media
         SET favorite = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(favorite ? 1 : 0, Date.now(), id);
  }

  markRemoteOpened(id: string, openedAt = Date.now()): void {
    this.db
      .prepare(
        `UPDATE music_remote_media
         SET opened_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(openedAt, openedAt, id);
  }

  querySpecial(
    kind: "favorites" | "recent",
    offset: number,
    limit: number,
  ): { items: MediaItem[]; total: number } {
    const where =
      (kind === "favorites" ? "favorite = 1" : "opened_at IS NOT NULL") +
      " AND deleted_at IS NULL AND (id LIKE 'online:netease:%' OR id LIKE 'online:qq:%' OR id LIKE 'online:ytm:%')";
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(0, Math.min(100, Number(limit) || 0));

    const rows = this.db
      .prepare(
        `SELECT data_json, favorite, opened_at
         FROM music_remote_media
         WHERE ${where}
         ORDER BY opened_at DESC, id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(safeLimit, safeOffset) as {
      data_json: string;
      favorite: number;
      opened_at: number | null;
    }[];

    const items = rows.map((row) => ({
      ...JSON.parse(row.data_json),
      favorite: Boolean(row.favorite),
      lastOpened: row.opened_at ?? undefined,
    }));

    const total = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM music_remote_media WHERE ${where}`,
          )
          .get() as { count: number }
      ).count,
    );

    return { items, total };
  }

  clearRecent(id?: string): number {
    const now = Date.now();
    if (id !== undefined) {
      if (!this.getRemoteItem(id)) throw new Error("该历史条目不可用");
      return Number(
        this.db
          .prepare(
            `UPDATE music_remote_media
             SET opened_at = NULL, updated_at = ?
             WHERE opened_at IS NOT NULL AND deleted_at IS NULL AND id = ?`,
          )
          .run(now, id).changes,
      );
    }
    return Number(
      this.db
        .prepare(
          `UPDATE music_remote_media
           SET opened_at = NULL, updated_at = ?
           WHERE opened_at IS NOT NULL AND deleted_at IS NULL`,
        )
        .run(now).changes,
    );
  }

  searchMusic(query: string, limit = 50): FtsSearchResult[] {
    return this.unified.search(query, { entityTypes: ["music"], limit });
  }

  close(): void {
    if (this.ownsDb) {
      this.unified.close();
    }
  }
}
