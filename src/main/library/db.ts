import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { Library, MediaItem, MediaType } from "../../shared/types";
import { isWithin } from "../core";
import { tryLoadKaleidNative } from "../kaleidNative";

export interface WorkerParentPort {
  on(event: string, fn: (event: { data: any }) => void): void;
  postMessage(data: unknown): void;
}

export interface LibraryDbContext {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly port: WorkerParentPort;
  hash(value: string): string;
  rowItem(row: any): MediaItem;
  item(id: string): MediaItem;
  library(id: string): Library;
  libraries(): Library[];
  authorizedFile(value: MediaItem): Promise<string>;
  preference(key: string): any;
  savePreference(key: string, value: unknown): void;
  thumbnail(input: string | Buffer, id: string): Promise<string>;
  networkFetch(
    input: string,
    init?: RequestInit,
    key?: string,
  ): Promise<Response>;
  handleNetworkResponse(data: { requestId?: string; [k: string]: any }): void;
  publishIndexChange(
    ids: string[],
    removedIds?: string[],
    structural?: boolean,
    libraryIds?: string[],
    types?: MediaType[],
  ): void;
  setIndexChangePublisher(
    fn: (
      ids: string[],
      removedIds?: string[],
      structural?: boolean,
      libraryIds?: string[],
      types?: MediaType[],
    ) => void,
  ): void;
}

export function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export async function openLibraryDb(
  dataDir: string,
  port: WorkerParentPort,
): Promise<LibraryDbContext> {
  await fs.mkdir(path.join(dataDir, "cache"), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "library.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS libraries(id TEXT PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL,roots TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,type TEXT NOT NULL,path TEXT NOT NULL,folder TEXT NOT NULL,title TEXT NOT NULL,ext TEXT NOT NULL,size INTEGER NOT NULL,modifiedAt INTEGER NOT NULL,addedAt INTEGER NOT NULL,metadata TEXT NOT NULL DEFAULT '{}',cover TEXT,favorite INTEGER NOT NULL DEFAULT 0,missing INTEGER NOT NULL DEFAULT 0,lastOpened INTEGER,progress TEXT,fileIdentity TEXT,changeTimeMs INTEGER,UNIQUE(type,path));
CREATE TABLE IF NOT EXISTS memberships(libraryId TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,mediaId TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,PRIMARY KEY(libraryId,mediaId));
CREATE INDEX IF NOT EXISTS idx_media_type ON media(type); CREATE INDEX IF NOT EXISTS idx_media_folder ON media(folder);
CREATE INDEX IF NOT EXISTS idx_media_recent ON media(lastOpened DESC); CREATE INDEX IF NOT EXISTS idx_members_media ON memberships(mediaId);
CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS music_playlists(id TEXT PRIMARY KEY,name TEXT NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS music_playlist_tracks(playlistId TEXT NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE,mediaId TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,position INTEGER NOT NULL,PRIMARY KEY(playlistId,mediaId));
CREATE TABLE IF NOT EXISTS music_overrides(mediaId TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,originalMetadata TEXT NOT NULL,originalCover TEXT,fields TEXT NOT NULL DEFAULT '{}',lyric TEXT,source TEXT);
CREATE TABLE IF NOT EXISTS audio_analysis(mediaId TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,fileIdentity TEXT,changeTimeMs INTEGER NOT NULL,gainDb REAL NOT NULL,analyzedAt INTEGER NOT NULL);
`);
  const mediaColumns = new Set(
    (db.prepare("PRAGMA table_info(media)").all() as any[]).map(
      (column) => column.name,
    ),
  );
  if (!mediaColumns.has("fileIdentity"))
    db.exec("ALTER TABLE media ADD COLUMN fileIdentity TEXT");
  if (!mediaColumns.has("changeTimeMs"))
    db.exec("ALTER TABLE media ADD COLUMN changeTimeMs INTEGER");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_media_identity ON media(type,fileIdentity)",
  );

  const networkReplies = new Map<
    string,
    {
      resolve(value: any): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
      signal?: AbortSignal;
      abort?: () => void;
    }
  >();
  let networkRequestId = 0;

  function networkFetch(
    input: string,
    init: RequestInit = {},
    key = "music.matching",
  ) {
    const requestId = `worker-network-${++networkRequestId}`;
    return new Promise<Response>((resolve, reject) => {
      const finish = () => {
        const pending = networkReplies.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.signal?.removeEventListener("abort", pending.abort!);
        networkReplies.delete(requestId);
      };
      const timer = setTimeout(() => {
        port.postMessage({ event: "network-cancel", requestId });
        finish();
        reject(new Error("在线请求超时"));
      }, 35000);
      const abort = () => {
        port.postMessage({ event: "network-cancel", requestId });
        finish();
        reject(new DOMException("在线请求已取消", "AbortError"));
      };
      networkReplies.set(requestId, {
        resolve: (message) => {
          finish();
          if (message.error) reject(new Error(message.error));
          else
            resolve(
              new Response(
                [204, 205, 304].includes(message.status) ? null : message.body,
                {
                  status: message.status,
                  headers: message.headers,
                },
              ),
            );
        },
        reject,
        timer,
        signal: init.signal ?? undefined,
        abort,
      });
      if (init.signal?.aborted) {
        abort();
        return;
      }
      init.signal?.addEventListener("abort", abort, { once: true });
      port.postMessage({
        event: "network-request",
        requestId,
        key,
        url: input,
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: typeof init.body === "string" ? init.body : undefined,
      });
    });
  }

  function handleNetworkResponse(data: { requestId?: string; [k: string]: any }) {
    networkReplies.get(String(data.requestId))?.resolve(data);
  }

  function rowItem(row: any): MediaItem {
    const override = db
      .prepare("SELECT fields FROM music_overrides WHERE mediaId=?")
      .get(row.id) as { fields: string } | undefined;
    return {
      ...JSON.parse(row.metadata),
      ...row,
      ...(override ? JSON.parse(override.fields) : {}),
      metadata: undefined,
      favorite: Boolean(row.favorite),
      missing: Boolean(row.missing),
      progress: row.progress ? JSON.parse(row.progress) : undefined,
      libraryIds: db
        .prepare("SELECT libraryId FROM memberships WHERE mediaId=?")
        .all(row.id)
        .map((m: any) => m.libraryId),
    };
  }

  function item(id: string): MediaItem {
    const row = db.prepare("SELECT * FROM media WHERE id=?").get(id);
    if (!row) throw new Error("找不到该媒体条目");
    return rowItem(row);
  }

  function library(id: string): Library {
    const row: any = db.prepare("SELECT * FROM libraries WHERE id=?").get(id);
    if (!row) throw new Error("媒体库不存在");
    return {
      ...row,
      roots: JSON.parse(row.roots),
      count: (
        db
          .prepare("SELECT COUNT(*) AS n FROM memberships WHERE libraryId=?")
          .get(id) as any
      ).n,
    };
  }

  function libraries(): Library[] {
    return db
      .prepare("SELECT id FROM libraries ORDER BY createdAt")
      .all()
      .map((r: any) => library(r.id));
  }

  async function authorizedFile(value: MediaItem): Promise<string> {
    const resolved = await fs.realpath(value.path);
    const allowed = value.libraryIds.flatMap((id) => library(id).roots);
    if (!allowed.some((root) => isWithin(root, resolved)))
      throw new Error("文件已不在授权目录内，请重新扫描");
    return resolved;
  }

  function preference(key: string) {
    const row = db
      .prepare("SELECT value FROM preferences WHERE key=?")
      .get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }

  function savePreference(key: string, value: unknown) {
    db.prepare(
      "INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(key, JSON.stringify(value));
  }

  async function thumbnail(input: string | Buffer, id: string): Promise<string> {
    const target = path.join(dataDir, "cache", `${id}.jpg`);
    const native = tryLoadKaleidNative();
    if (native) {
      try {
        const opts = {
          maxWidth: 640,
          maxHeight: 640,
          quality: 82,
          backgroundRgb: [0x19, 0x19, 0x1f] as [number, number, number],
          maxInputPixels: 100_000_000,
        };
        if (typeof input === "string") {
          await native.createThumbnailFileAsync(input, target, opts);
        } else {
          await native.createThumbnailFromBytesToFileAsync(input, target, opts);
        }
        return `${id}.jpg`;
      } catch {
        // Fall back to sharp for unsupported formats (e.g. AVIF/HEIF/TIFF/SVG).
      }
    }
    await sharp(input, { limitInputPixels: 100_000_000 })
      .rotate()
      .resize(640, 640, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#19191f" })
      .jpeg({ quality: 82 })
      .toFile(target);
    return `${id}.jpg`;
  }

  let indexChangePublisher: (
    ids: string[],
    removedIds?: string[],
    structural?: boolean,
    libraryIds?: string[],
    types?: MediaType[],
  ) => void = () => {};

  return {
    db,
    dataDir,
    port,
    hash: hashValue,
    rowItem,
    item,
    library,
    libraries,
    authorizedFile,
    preference,
    savePreference,
    thumbnail,
    networkFetch,
    handleNetworkResponse,
    publishIndexChange: (
      ids,
      removedIds = [],
      structural = false,
      libraryIds = [],
      types = [],
    ) => indexChangePublisher(ids, removedIds, structural, libraryIds, types),
    setIndexChangePublisher: (fn) => {
      indexChangePublisher = fn;
    },
  };
}
