import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";
import type { Progress } from "../../shared/types";
import type {
  NovelDownloadTask,
  NovelSourceId,
  OnlineNovelChapterRef,
  OnlineNovelDetails,
  OnlineNovelRef,
} from "../../shared/onlineNovels";
import type {
  NovelRuntimeMeta,
  NovelRuntimeState,
  NovelScriptRuntime,
} from "./novelRuntime";
import { hash } from "./content";

export interface SavedNovel extends OnlineNovelDetails {
  openedAt?: number;
}

export interface SourceSettings {
  [key: string]: unknown;
  enabled: boolean;
  apiNode?: string;
  credentials?: string;
  sourceUrl?: string;
  sourceHash?: string;
  update?: boolean;
}

export interface SavedSource {
  id: NovelSourceId;
  script: string;
  url: string;
  hash: string;
  meta: NovelRuntimeMeta;
  settings: SourceSettings;
  error?: string;
}

export interface ActiveSource extends SavedSource {
  runtime: NovelScriptRuntime;
  runtimeState: NovelRuntimeState;
  logged: boolean;
}

export interface BundleRecord {
  file: string;
  hash: string;
  version: number;
  requiredFont: boolean;
  size: number;
}

export interface ProgressRecord {
  progress: Progress;
  version?: number;
}

export interface SavedTask extends NovelDownloadTask {
  directory: string;
  bundle?: BundleRecord;
  retryCount?: number;
}

export const bookKey = (ref: OnlineNovelRef) =>
  hash(JSON.stringify([ref.sourceId, ref.novelId]));

export const chapterKey = (ref: OnlineNovelChapterRef) =>
  hash(JSON.stringify([ref.sourceId, ref.novelId, ref.chapterId]));

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export async function coverType(data: Uint8Array) {
  const type = await fileTypeFromBuffer(data);
  if (!type?.mime.startsWith("image/")) throw new Error("封面不是图片");
  // A valid header alone does not make a complete, decodable cached image.
  await sharp(data, { failOn: "error" }).stats();
  return type.mime;
}

export async function atomicWrite(file: string, data: Uint8Array) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.part`;
  try {
    await fs.writeFile(temp, data);
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

export function validateSourceId(
  id: NovelSourceId,
  sourcesById: Map<NovelSourceId, SavedSource>,
): NovelSourceId {
  if (
    typeof id !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) ||
    !sourcesById.has(id)
  )
    throw new Error("无效小说源");
  return id;
}

export function validateNovelRef<T extends OnlineNovelRef>(ref: T): T {
  if (!ref || typeof ref !== "object") throw new Error("无效作品引用");
  if (
    typeof ref.sourceId !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(ref.sourceId)
  )
    throw new Error("无效作品来源标识");
  if (
    typeof ref.novelId !== "string" ||
    !ref.novelId.trim() ||
    ref.novelId.length > 4096
  )
    throw new Error("无效作品标识");
  if (
    "chapterId" in ref &&
    (typeof ref.chapterId !== "string" ||
      !ref.chapterId.trim() ||
      ref.chapterId.length > 4096)
  )
    throw new Error("无效章节标识");
  return {
    sourceId: ref.sourceId,
    novelId: ref.novelId,
    ...("chapterId" in ref ? { chapterId: ref.chapterId } : {}),
  } as T;
}

export function validateNovelPage(page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000)
    throw new Error("无效页码");
}
