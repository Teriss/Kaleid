export {
  UNIFIED_DB_FILENAME,
  UnifiedDatabase,
  closeSharedUnifiedDatabase,
  getOrOpenUnifiedDatabase,
  openUnifiedDatabase,
} from "./database";
export {
  deleteSearchDocument,
  escapeFtsQuery,
  flattenComicTags,
  rebuildSearchFts,
  searchFts,
  tokenizeForFts,
  upsertSearchDocument,
} from "./fts";
export { migrateLegacyDatabases } from "./legacyMigration";
export {
  createSnapshotBackup,
  getAppliedMigrations,
  getSchemaVersion,
  runMigrations,
  type RunMigrationsOptions,
  type RunMigrationsResult,
} from "./migrations";
export {
  BUILTIN_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  UNIFIED_SCHEMA_V1_SQL,
} from "./schema";
export type {
  AppliedMigration,
  BackupFileEntry,
  BackupManifest,
  FtsDocumentInput,
  FtsSearchOptions,
  FtsSearchResult,
  LegacyImportStatus,
  LegacyMigrationReport,
  LegacyPaths,
  LegacySourceKey,
  LegacySourceReport,
  Migration,
  SearchEntityType,
  UnifiedDatabaseOptions,
} from "./types";
