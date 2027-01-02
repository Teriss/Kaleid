import type { DatabaseSync } from "node:sqlite";
import type {
  FtsDocumentInput,
  FtsSearchOptions,
  FtsSearchResult,
  SearchEntityType,
} from "./types";

// CJK Unified Ideographs, Extension A, Compatibility Ideographs, Hiragana, Katakana, Hangul.
const CJK_CHAR_RE =
  /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const CJK_CHAR_GLOBAL_RE =
  /([\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF])/g;
const SEGMENT_RE =
  /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]+|[\p{L}\p{N}_]+/gu;

/**
 * Separates CJK characters with spaces while leaving Latin/numeric words intact,
 * allowing SQLite FTS5's unicode61 tokenizer to match 1-char, 2-char, and phrase
 * CJK queries as well as English prefix queries.
 */
export function tokenizeForFts(value: string): string {
  if (!value) return "";
  return value.replace(CJK_CHAR_GLOBAL_RE, " $1 ").replace(/\s+/g, " ").trim();
}

function escapeQuoted(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

/**
 * Converts arbitrary user input into a safe SQLite FTS5 MATCH expression.
 * Special characters, quotes, punctuation, and reserved FTS5 operators (AND/OR/NOT/NEAR)
 * are neutralized so malformed user queries never throw SQLite syntax errors.
 */
export function escapeFtsQuery(rawQuery: string): string {
  if (typeof rawQuery !== "string") return "";
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";

  const matches = trimmed.match(SEGMENT_RE);
  if (!matches || matches.length === 0) return "";

  const terms: string[] = [];
  for (const segment of matches) {
    if (CJK_CHAR_RE.test(segment)) {
      const spaced = Array.from(segment).join(" ");
      terms.push(escapeQuoted(spaced));
    } else {
      terms.push(`${escapeQuoted(segment)}*`);
    }
  }
  return terms.join(" ");
}

function normalizeTags(tags?: string | string[]): string {
  if (!tags) return "";
  if (Array.isArray(tags)) {
    return tags
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
      .join(" ");
  }
  return String(tags).trim();
}

export function flattenComicTags(tags: unknown): string {
  if (!tags) return "";
  if (typeof tags === "string") return tags;
  if (Array.isArray(tags)) {
    return tags
      .map((item) => flattenComicTags(item))
      .filter(Boolean)
      .join(" ");
  }
  if (typeof tags === "object") {
    const record = tags as Record<string, unknown>;
    if (Array.isArray(record.$map)) {
      return record.$map
        .map((entry: unknown) => {
          if (!Array.isArray(entry)) return "";
          const [ns, vals] = entry;
          return `${String(ns ?? "")} ${flattenComicTags(vals)}`.trim();
        })
        .filter(Boolean)
        .join(" ");
    }
    return Object.entries(record)
      .map(([key, value]) => `${key} ${flattenComicTags(value)}`.trim())
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

let savepointCounter = 0;

function runInSavepoint<T>(db: DatabaseSync, fn: () => T): T {
  const sp = `sp_fts_${++savepointCounter}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
    } catch {
      // Ignore secondary rollback errors.
    }
    throw error;
  }
}

export function upsertSearchDocument(
  db: DatabaseSync,
  doc: FtsDocumentInput,
): void {
  const now = doc.updatedAt ?? Date.now();
  const sourceId = doc.sourceId ?? "";
  const title = doc.title ?? "";
  const subtitle = doc.subtitle ?? "";
  const author = doc.author ?? "";
  const tags = normalizeTags(doc.tags);
  const description = doc.description ?? "";
  const extraText = doc.extraText ?? "";

  runInSavepoint(db, () => {
    db.prepare(
      `INSERT INTO search_documents (
        entity_type, entity_id, source_id, title, subtitle, author, tags, description, extra_text, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(entity_type, entity_id) DO UPDATE SET
        source_id = excluded.source_id,
        title = excluded.title,
        subtitle = excluded.subtitle,
        author = excluded.author,
        tags = excluded.tags,
        description = excluded.description,
        extra_text = excluded.extra_text,
        updated_at = excluded.updated_at,
        deleted_at = NULL`,
    ).run(
      doc.entityType,
      doc.entityId,
      sourceId,
      title,
      subtitle,
      author,
      tags,
      description,
      extraText,
      now,
    );

    db.prepare(
      "DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?",
    ).run(doc.entityType, doc.entityId);

    db.prepare(
      `INSERT INTO search_fts (
        entity_type, entity_id, source_id, title, subtitle, author, tags, description, extra_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      doc.entityType,
      doc.entityId,
      sourceId,
      tokenizeForFts(title),
      tokenizeForFts(subtitle),
      tokenizeForFts(author),
      tokenizeForFts(tags),
      tokenizeForFts(description),
      tokenizeForFts(extraText),
    );
  });
}

export function deleteSearchDocument(
  db: DatabaseSync,
  entityType: SearchEntityType,
  entityId: string,
  now = Date.now(),
): void {
  runInSavepoint(db, () => {
    db.prepare(
      `UPDATE search_documents
       SET deleted_at = ?, updated_at = ?
       WHERE entity_type = ? AND entity_id = ? AND deleted_at IS NULL`,
    ).run(now, now, entityType, entityId);

    db.prepare(
      "DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?",
    ).run(entityType, entityId);
  });
}

export function searchFts(
  db: DatabaseSync,
  query: string,
  options: FtsSearchOptions = {},
): FtsSearchResult[] {
  const ftsQuery = escapeFtsQuery(query);
  if (!ftsQuery) return [];

  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const conditions: string[] = ["search_fts MATCH ?", "d.deleted_at IS NULL"];
  const params: (string | number)[] = [ftsQuery];

  if (options.entityTypes && options.entityTypes.length > 0) {
    const placeholders = options.entityTypes.map(() => "?").join(", ");
    conditions.push(`d.entity_type IN (${placeholders})`);
    params.push(...options.entityTypes);
  }

  if (options.sourceId) {
    conditions.push("d.source_id = ?");
    params.push(options.sourceId);
  }

  params.push(limit, offset);

  const sql = `
    SELECT
      d.entity_type AS entityType,
      d.entity_id AS entityId,
      d.source_id AS sourceId,
      d.title AS title,
      d.subtitle AS subtitle,
      d.author AS author,
      d.tags AS tags,
      d.description AS description,
      d.extra_text AS extraText,
      d.updated_at AS updatedAt,
      bm25(search_fts, 0.0, 0.0, 0.0, 10.0, 5.0, 5.0, 4.0, 2.0, 1.0) AS rank
    FROM search_fts
    INNER JOIN search_documents d
      ON d.entity_type = search_fts.entity_type
     AND d.entity_id = search_fts.entity_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY rank ASC, d.updated_at DESC
    LIMIT ? OFFSET ?
  `;

  return db.prepare(sql).all(...params) as unknown as FtsSearchResult[];
}

export function rebuildSearchFts(db: DatabaseSync): number {
  return runInSavepoint(db, () => {
    db.exec("DELETE FROM search_fts");
    const rows = db
      .prepare(
        `SELECT entity_type, entity_id, source_id, title, subtitle, author, tags, description, extra_text
         FROM search_documents
         WHERE deleted_at IS NULL`,
      )
      .all() as {
      entity_type: string;
      entity_id: string;
      source_id: string;
      title: string;
      subtitle: string;
      author: string;
      tags: string;
      description: string;
      extra_text: string;
    }[];

    const insert = db.prepare(
      `INSERT INTO search_fts (
        entity_type, entity_id, source_id, title, subtitle, author, tags, description, extra_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const row of rows) {
      insert.run(
        row.entity_type,
        row.entity_id,
        row.source_id,
        tokenizeForFts(row.title),
        tokenizeForFts(row.subtitle),
        tokenizeForFts(row.author),
        tokenizeForFts(row.tags),
        tokenizeForFts(row.description),
        tokenizeForFts(row.extra_text),
      );
    }
    return rows.length;
  });
}
