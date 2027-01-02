import type { Migration } from "./types";

export const UNIFIED_SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_imports (
  source_key TEXT PRIMARY KEY,
  source_path TEXT NOT NULL,
  backup_path TEXT,
  status TEXT NOT NULL,
  imported_count INTEGER NOT NULL DEFAULT 0,
  imported_at INTEGER NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS app_kv (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS idx_app_kv_active
  ON app_kv(namespace, deleted_at, updated_at DESC);

-- ============================================================
-- Online Comics
-- ============================================================

CREATE TABLE IF NOT EXISTS comic_sources (
  id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL DEFAULT '',
  script TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT NOT NULL DEFAULT '{}',
  secret TEXT NOT NULL DEFAULT '',
  error TEXT,
  has_update INTEGER NOT NULL DEFAULT 0,
  image_epoch TEXT,
  extra_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comic_sources_active
  ON comic_sources(deleted_at, enabled);

CREATE TABLE IF NOT EXISTS comics (
  comic_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  comic_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT,
  cover TEXT NOT NULL DEFAULT '',
  description TEXT,
  uploader TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  last_chapter_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  preferences_json TEXT,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comics_ref
  ON comics(source_id, comic_id);
CREATE INDEX IF NOT EXISTS idx_comics_favorite
  ON comics(favorite, opened_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_comics_opened
  ON comics(opened_at DESC)
  WHERE deleted_at IS NULL AND opened_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS comic_favorite_ids (
  comic_key TEXT PRIMARY KEY,
  favorite_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS comic_download_covers (
  comic_key TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS comic_progress (
  chapter_key TEXT PRIMARY KEY,
  comic_key TEXT,
  source_id TEXT,
  comic_id TEXT,
  chapter_id TEXT,
  page INTEGER,
  comic_offset REAL,
  completed INTEGER NOT NULL DEFAULT 0,
  progress_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comic_progress_comic
  ON comic_progress(comic_key)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS comic_hub_items (
  list_name TEXT NOT NULL,
  item_id TEXT NOT NULL,
  ref_kind TEXT NOT NULL,
  source_id TEXT,
  comic_id TEXT,
  media_id TEXT,
  added_at INTEGER NOT NULL,
  ref_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (list_name, item_id)
);
CREATE INDEX IF NOT EXISTS idx_comic_hub_list
  ON comic_hub_items(list_name, added_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS comic_follows (
  follow_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  comic_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  checked_at INTEGER,
  error TEXT,
  baseline_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
  new_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
  ref_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comic_follows_added
  ON comic_follows(added_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS comic_bookmarks (
  id TEXT PRIMARY KEY,
  chapter_key TEXT NOT NULL,
  page INTEGER NOT NULL DEFAULT 0,
  offset REAL NOT NULL DEFAULT 0,
  bookmark_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comic_bookmarks_chapter
  ON comic_bookmarks(chapter_key)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS comic_downloads (
  id TEXT PRIMARY KEY,
  comic_key TEXT NOT NULL,
  source_id TEXT NOT NULL,
  comic_id TEXT NOT NULL,
  chapter_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  comic_title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  directory TEXT NOT NULL DEFAULT '',
  pages_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comic_downloads_state
  ON comic_downloads(state, created_at)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_comic_downloads_source
  ON comic_downloads(source_id, state)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_comic_downloads_comic
  ON comic_downloads(comic_key, state)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS comic_assets (
  token TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  comic_id TEXT NOT NULL,
  chapter_id TEXT,
  url TEXT NOT NULL,
  page_index INTEGER NOT NULL DEFAULT 0,
  thumbnail INTEGER NOT NULL DEFAULT 0,
  preview INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- ============================================================
-- Online Novels
-- ============================================================

CREATE TABLE IF NOT EXISTS novel_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL DEFAULT '',
  script TEXT NOT NULL DEFAULT '',
  has_script INTEGER NOT NULL DEFAULT 0,
  has_settings INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT NOT NULL DEFAULT '{}',
  settings_json TEXT NOT NULL DEFAULT '{}',
  script_settings_json TEXT NOT NULL DEFAULT '{}',
  runtime_data_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_novel_sources_active
  ON novel_sources(deleted_at, has_script);

CREATE TABLE IF NOT EXISTS novels (
  book_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL DEFAULT '',
  novel_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  author TEXT,
  cover TEXT,
  description TEXT,
  remote_updated_at TEXT,
  opened_at INTEGER,
  last_chapter_id TEXT,
  has_details INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  details_json TEXT,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_novels_ref
  ON novels(source_id, novel_id);
CREATE INDEX IF NOT EXISTS idx_novels_opened
  ON novels(opened_at DESC)
  WHERE deleted_at IS NULL AND opened_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS novel_collections (
  list_name TEXT NOT NULL,
  book_key TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  novel_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  baseline_json TEXT,
  new_chapter_ids_json TEXT,
  checked_at INTEGER,
  error TEXT,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (list_name, book_key)
);
CREATE INDEX IF NOT EXISTS idx_novel_collections_list
  ON novel_collections(list_name, added_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS novel_progress (
  chapter_key TEXT PRIMARY KEY,
  book_key TEXT,
  source_id TEXT,
  novel_id TEXT,
  chapter_id TEXT,
  completed INTEGER NOT NULL DEFAULT 0,
  version INTEGER,
  progress_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_novel_progress_book
  ON novel_progress(book_key)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS novel_bookmarks (
  id TEXT PRIMARY KEY,
  book_key TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  novel_id TEXT NOT NULL DEFAULT '',
  chapter_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  progress_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_novel_bookmarks_book
  ON novel_bookmarks(book_key, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS novel_downloads (
  id TEXT PRIMARY KEY,
  book_key TEXT NOT NULL,
  source_id TEXT NOT NULL,
  novel_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  novel_title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  size INTEGER,
  error TEXT,
  retry_at INTEGER,
  retry_count INTEGER,
  directory TEXT NOT NULL DEFAULT '',
  bundle_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_novel_downloads_state
  ON novel_downloads(state, created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_novel_downloads_source
  ON novel_downloads(source_id, state)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_novel_downloads_book
  ON novel_downloads(book_key, state)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS novel_chapter_cache (
  chapter_key TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  hash TEXT NOT NULL,
  version INTEGER NOT NULL,
  required_font INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS novel_covers (
  cover_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  url TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS novel_export_quotes (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  novel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cost REAL NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- ============================================================
-- Music State & Remote Library Metadata
-- ============================================================

CREATE TABLE IF NOT EXISTS music_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS music_playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_music_playlists_active
  ON music_playlists(deleted_at, created_at ASC);

CREATE TABLE IF NOT EXISTS music_playlist_items (
  playlist_id TEXT NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE,
  song_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (playlist_id, song_id)
);
CREATE INDEX IF NOT EXISTS idx_music_playlist_items_order
  ON music_playlist_items(playlist_id, position ASC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS music_remote_media (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL,
  favorite INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_music_remote_favorite
  ON music_remote_media(favorite, opened_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_music_remote_opened
  ON music_remote_media(opened_at DESC)
  WHERE deleted_at IS NULL AND opened_at IS NOT NULL;

-- ============================================================
-- Unified FTS5 Full-Text Search
-- ============================================================

CREATE TABLE IF NOT EXISTS search_documents (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  extra_text TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_search_documents_active
  ON search_documents(entity_type, deleted_at, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  entity_type UNINDEXED,
  entity_id UNINDEXED,
  source_id UNINDEXED,
  title,
  subtitle,
  author,
  tags,
  description,
  extra_text,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export const BUILTIN_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial_unified_schema_and_fts5",
    up(db) {
      db.exec(UNIFIED_SCHEMA_V1_SQL);
    },
  },
];

export const LATEST_SCHEMA_VERSION =
  BUILTIN_MIGRATIONS[BUILTIN_MIGRATIONS.length - 1]!.version;
