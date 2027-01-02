import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  deleteSearchDocument,
  rebuildSearchFts,
  searchFts,
  upsertSearchDocument,
} from "./fts";
import { migrateLegacyDatabases } from "./legacyMigration";
import {
  getAppliedMigrations,
  getSchemaVersion,
  runMigrations,
  type RunMigrationsResult,
} from "./migrations";
import { BUILTIN_MIGRATIONS } from "./schema";
import type {
  AppliedMigration,
  FtsDocumentInput,
  FtsSearchOptions,
  FtsSearchResult,
  LegacyMigrationReport,
  LegacyPaths,
  SearchEntityType,
  UnifiedDatabaseOptions,
} from "./types";

export const UNIFIED_DB_FILENAME = "kaleid.sqlite";

export class UnifiedDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly userDataDir?: string;
  readonly backupDir?: string;
  readonly migrationResult: RunMigrationsResult;
  readonly legacyMigrationReport: LegacyMigrationReport | null;
  private closed = false;

  constructor(options: UnifiedDatabaseOptions) {
    this.dbPath = options.dbPath;
    this.userDataDir = options.userDataDir;
    this.backupDir =
      options.backupDir ??
      (options.userDataDir
        ? path.join(options.userDataDir, "backups")
        : options.dbPath !== ":memory:"
          ? path.join(path.dirname(options.dbPath), "backups")
          : undefined);

    if (options.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(options.dbPath);
    try {
      this.db.exec(
        "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
      );

      const allMigrations = [
        ...BUILTIN_MIGRATIONS,
        ...(options.extraMigrations ?? []),
      ];

      this.migrationResult = runMigrations(this.db, allMigrations, {
        dbPath: options.dbPath,
        backupRoot: this.backupDir,
        backupBeforeMigrate: options.backupBeforeSchemaMigration !== false,
      });

      const shouldAutoMigrate =
        options.autoMigrateLegacy ??
        Boolean(options.userDataDir || options.legacyPaths);

      this.legacyMigrationReport = shouldAutoMigrate
        ? migrateLegacyDatabases(this.db, {
            userDataDir: options.userDataDir,
            backupRoot: this.backupDir,
            legacyPaths: options.legacyPaths,
          })
        : null;
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors during constructor cleanup.
      }
      this.closed = true;
      throw error;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  schemaVersion(): number {
    return getSchemaVersion(this.db);
  }

  appliedMigrations(): AppliedMigration[] {
    return getAppliedMigrations(this.db);
  }

  migrateLegacy(legacyPaths?: LegacyPaths): LegacyMigrationReport {
    return migrateLegacyDatabases(this.db, {
      userDataDir: this.userDataDir,
      backupRoot: this.backupDir,
      legacyPaths,
    });
  }

  upsertSearchDocument(doc: FtsDocumentInput): void {
    upsertSearchDocument(this.db, doc);
  }

  deleteSearchDocument(
    entityType: SearchEntityType,
    entityId: string,
    now?: number,
  ): void {
    deleteSearchDocument(this.db, entityType, entityId, now);
  }

  search(query: string, options?: FtsSearchOptions): FtsSearchResult[] {
    return searchFts(this.db, query, options);
  }

  rebuildSearchIndex(): number {
    return rebuildSearchFts(this.db);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore secondary rollback errors.
      }
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

let sharedInstance: UnifiedDatabase | null = null;

export function openUnifiedDatabase(
  options: UnifiedDatabaseOptions,
): UnifiedDatabase {
  return new UnifiedDatabase(options);
}

export function getOrOpenUnifiedDatabase(
  userDataDir: string,
  options?: Partial<UnifiedDatabaseOptions>,
): UnifiedDatabase {
  const dbPath =
    options?.dbPath ?? path.join(userDataDir, UNIFIED_DB_FILENAME);
  if (
    sharedInstance &&
    !sharedInstance.isClosed &&
    path.resolve(sharedInstance.dbPath) === path.resolve(dbPath)
  ) {
    return sharedInstance;
  }
  sharedInstance = new UnifiedDatabase({
    ...options,
    dbPath,
    userDataDir,
  });
  return sharedInstance;
}

export function closeSharedUnifiedDatabase(): void {
  if (sharedInstance) {
    sharedInstance.close();
    sharedInstance = null;
  }
}
