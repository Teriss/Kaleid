import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  appliedAt: number;
}

export interface BackupFileEntry {
  sourcePath: string;
  backupPath: string;
  bytes: number;
}

export interface BackupManifest {
  backupDir: string;
  manifestPath: string;
  createdAt: number;
  reason: string;
  files: BackupFileEntry[];
}

export interface LegacyPaths {
  comicOnlineDb?: string;
  onlineNovelsDb?: string;
  musicStateJson?: string;
  musicSqliteDb?: string;
}

export type LegacySourceKey =
  | "comic-online"
  | "online-novels"
  | "music-state"
  | "music-sqlite";

export type LegacyImportStatus =
  | "completed"
  | "already_migrated"
  | "skipped_missing"
  | "failed";

export interface LegacySourceReport {
  sourceKey: LegacySourceKey;
  sourcePath: string;
  status: LegacyImportStatus;
  importedCount: number;
  skippedMalformedCount: number;
  error?: string;
}

export interface LegacyMigrationReport {
  backup: BackupManifest | null;
  sources: LegacySourceReport[];
}

export type SearchEntityType = "comic" | "novel" | "music" | "media";

export interface FtsDocumentInput {
  entityType: SearchEntityType;
  entityId: string;
  sourceId?: string;
  title: string;
  subtitle?: string;
  author?: string;
  tags?: string | string[];
  description?: string;
  extraText?: string;
  updatedAt?: number;
}

export interface FtsSearchOptions {
  entityTypes?: SearchEntityType[];
  sourceId?: string;
  limit?: number;
  offset?: number;
}

export interface FtsSearchResult {
  entityType: SearchEntityType;
  entityId: string;
  sourceId: string;
  title: string;
  subtitle: string;
  author: string;
  tags: string;
  description: string;
  extraText: string;
  updatedAt: number;
  rank: number;
}

export interface UnifiedDatabaseOptions {
  /** Absolute path to SQLite file, or ":memory:" for ephemeral databases. */
  dbPath: string;
  /** Optional userData root used to discover default legacy DB/JSON files and backups directory. */
  userDataDir?: string;
  /** Optional directory where pre-migration snapshot backups are written. Defaults to `<userDataDir>/backups` or `<dirname(dbPath)>/backups`. */
  backupDir?: string;
  /** Explicit legacy file overrides (useful for tests or custom layouts). */
  legacyPaths?: LegacyPaths;
  /** Automatically run legacy migration after opening when userDataDir or legacyPaths are provided. Defaults to true when userDataDir or legacyPaths is set. */
  autoMigrateLegacy?: boolean;
  /** Automatically back up existing DB files before applying schema migrations. Defaults to true. */
  backupBeforeSchemaMigration?: boolean;
  /** Optional extra migrations appended after built-in migrations (primarily for testing). */
  extraMigrations?: Migration[];
}
