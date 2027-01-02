import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  AppliedMigration,
  BackupFileEntry,
  BackupManifest,
  Migration,
} from "./types";

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    "-",
    pad(date.getMilliseconds(), 3),
  ].join("");
}

function migrationChecksum(migration: Migration): string {
  return createHash("sha256")
    .update(`${migration.version}:${migration.name}:${migration.up.toString()}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Copies existing files (plus `-wal` and `-shm` sidecars for SQLite files)
 * into a timestamped snapshot directory with a `manifest.json`.
 */
export function createSnapshotBackup(options: {
  backupRoot: string;
  reason: string;
  files: { sourcePath: string; relativeName?: string }[];
  now?: number;
}): BackupManifest | null {
  const existingTargets: { sourcePath: string; relativeName: string }[] = [];
  const seenSources = new Set<string>();

  for (const entry of options.files) {
    if (!entry.sourcePath) continue;
    const resolved = path.resolve(entry.sourcePath);
    if (seenSources.has(resolved) || !fs.existsSync(resolved)) continue;
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) continue;

    seenSources.add(resolved);
    const rel = entry.relativeName || path.basename(resolved);
    existingTargets.push({ sourcePath: resolved, relativeName: rel });

    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${resolved}${suffix}`;
      if (!seenSources.has(sidecar) && fs.existsSync(sidecar)) {
        const sidecarStat = fs.statSync(sidecar);
        if (sidecarStat.isFile()) {
          seenSources.add(sidecar);
          existingTargets.push({
            sourcePath: sidecar,
            relativeName: `${rel}${suffix}`,
          });
        }
      }
    }
  }

  if (existingTargets.length === 0) return null;

  const createdAt = options.now ?? Date.now();
  const suffix = randomBytes(3).toString("hex");
  const safeReason = options.reason.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const backupDir = path.join(
    options.backupRoot,
    `${safeReason}-${formatTimestamp(createdAt)}-${suffix}`,
  );
  fs.mkdirSync(backupDir, { recursive: true });

  const backedUp: BackupFileEntry[] = [];
  for (const target of existingTargets) {
    const dest = path.join(backupDir, target.relativeName);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(target.sourcePath, dest);
    const bytes = fs.statSync(dest).size;
    backedUp.push({
      sourcePath: target.sourcePath,
      backupPath: dest,
      bytes,
    });
  }

  const manifestPath = path.join(backupDir, "manifest.json");
  const manifest: BackupManifest = {
    backupDir,
    manifestPath,
    createdAt,
    reason: options.reason,
    files: backedUp,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

export function getAppliedMigrations(db: DatabaseSync): AppliedMigration[] {
  const tableExists = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!tableExists) return [];
  return db
    .prepare(
      "SELECT version, name, checksum, applied_at AS appliedAt FROM schema_migrations ORDER BY version ASC",
    )
    .all() as unknown as AppliedMigration[];
}

export function getSchemaVersion(db: DatabaseSync): number {
  const pragmaVersion = Number(
    (db.prepare("PRAGMA user_version").get() as { user_version: number })
      ?.user_version ?? 0,
  );
  const applied = getAppliedMigrations(db);
  const maxApplied = applied.length
    ? applied[applied.length - 1]!.version
    : 0;
  return Math.max(pragmaVersion, maxApplied);
}

export interface RunMigrationsOptions {
  dbPath?: string;
  backupRoot?: string;
  backupBeforeMigrate?: boolean;
}

export interface RunMigrationsResult {
  previousVersion: number;
  currentVersion: number;
  applied: AppliedMigration[];
  backup: BackupManifest | null;
}

export function runMigrations(
  db: DatabaseSync,
  migrations: Migration[],
  options: RunMigrationsOptions = {},
): RunMigrationsResult {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.version === sorted[i - 1]!.version) {
      throw new Error(`Duplicate migration version: ${sorted[i]!.version}`);
    }
  }

  const maxSupportedVersion = sorted.length
    ? sorted[sorted.length - 1]!.version
    : 0;
  const previousVersion = getSchemaVersion(db);

  if (previousVersion > maxSupportedVersion) {
    throw new Error(
      `统一数据库版本 (${previousVersion}) 高于当前应用支持版本 (${maxSupportedVersion})，请升级应用`,
    );
  }

  const pending = sorted.filter((m) => m.version > previousVersion);
  if (pending.length === 0) {
    return {
      previousVersion,
      currentVersion: previousVersion,
      applied: [],
      backup: null,
    };
  }

  let backup: BackupManifest | null = null;
  const shouldBackup =
    options.backupBeforeMigrate !== false &&
    Boolean(options.dbPath) &&
    options.dbPath !== ":memory:" &&
    previousVersion > 0 &&
    fs.existsSync(options.dbPath!);

  if (shouldBackup) {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Ignore checkpoint errors if database is not in WAL mode.
    }
    const backupRoot =
      options.backupRoot || path.join(path.dirname(options.dbPath!), "backups");
    backup = createSnapshotBackup({
      backupRoot,
      reason: `schema-v${previousVersion}-to-v${maxSupportedVersion}`,
      files: [{ sourcePath: options.dbPath! }],
    });
  }

  const appliedNow: AppliedMigration[] = [];
  for (const migration of pending) {
    const checksum = migrationChecksum(migration);
    const appliedAt = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          checksum TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
      `);
      db.prepare(
        `INSERT INTO schema_migrations (version, name, checksum, applied_at)
         VALUES (?, ?, ?, ?)`,
      ).run(migration.version, migration.name, checksum, appliedAt);
      db.exec(`PRAGMA user_version = ${Math.floor(migration.version)}`);
      db.exec("COMMIT");
      appliedNow.push({
        version: migration.version,
        name: migration.name,
        checksum,
        appliedAt,
      });
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore secondary rollback errors if SQLite already rolled back.
      }
      throw error;
    }
  }

  return {
    previousVersion,
    currentVersion: getSchemaVersion(db),
    applied: appliedNow,
    backup,
  };
}
