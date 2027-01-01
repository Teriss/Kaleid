import fs from "node:fs/promises";
import type {
  ComicDownloadTask,
  ComicFollowState,
  ComicHubRef,
  OnlineChapterRef,
  OnlineComicDetails,
  OnlineComicRef,
} from "../../shared/onlineComics";
import type { RuntimeState } from "./runtime";

export interface Source {
  imageEpoch?: string;
  staging?: boolean;
  id: string;
  script: string;
  url: string;
  hash: string;
  enabled: boolean;
  meta: any;
  state: RuntimeState;
  token?: string;
  error?: string;
  update?: boolean;
}

export interface SavedComic {
  ref: OnlineComicRef;
  details: OnlineComicDetails;
  favorite: boolean;
  opened?: number;
  lastChapterId?: string | null;
  preferences?: any;
}

export interface HubRecord {
  ref: ComicHubRef;
  addedAt: number;
}

export interface FollowRecord extends ComicFollowState {
  baselineChapterIds: string[];
}

export interface Download extends ComicDownloadTask {
  directory: string;
  pages: { file: string; size: number; hash: string }[];
}

export interface Asset extends OnlineChapterRef {
  url: string;
  index: number;
  thumbnail: boolean;
  preview?: boolean;
}

export const pairs = (value: any): [string, any][] =>
  value?.$map || Object.entries(value || {});

export const httpURL = (value: unknown) => {
  if (typeof value !== "string" || value.length > 16384)
    throw new Error("无效地址");
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("仅支持 HTTP(S) 地址");
  return url.href;
};

export const sourceURL = (value: unknown) => {
  const url = new URL(httpURL(value));
  const githubPath =
    url.hostname === "github.com"
      ? url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/)
      : null;
  if (githubPath) {
    const [, owner, repo, p] = githubPath;
    const parts = p.split("/").filter(Boolean);
    if (parts[0] === "refs" && ["heads", "tags"].includes(parts[1]))
      parts.splice(0, 2);
    const [ref, ...file] = parts;
    if (!ref || !file.length) return url.href;
    url.hostname = "raw.githubusercontent.com";
    url.pathname = `/${owner}/${repo}/${ref}/${file.join("/")}`;
  }
  return url.href;
};

export const refCheck = (ref: OnlineComicRef) => {
  if (
    !ref ||
    typeof ref.sourceId !== "string" ||
    typeof ref.comicId !== "string" ||
    !ref.comicId ||
    ref.comicId.length > 4096
  )
    throw new Error("无效漫画标识");
};

export const chapterCheck = (ref: OnlineChapterRef) => {
  refCheck(ref);
  if (
    ref.chapterId !== null &&
    (typeof ref.chapterId !== "string" || ref.chapterId.length > 4096)
  )
    throw new Error("无效章节标识");
};

export function abortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error("下载已暂停"));
    if (signal.aborted) {
      void operation.catch(() => {});
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
    void operation
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function chapters(
  value: any,
): { id: string | null; title: string; group?: string }[] {
  if (value == null) return [{ id: null, title: "正文" }];
  const result: { id: string | null; title: string; group?: string }[] = [];
  for (const [id, title] of pairs(value)) {
    if (title && typeof title === "object")
      for (const [child, label] of pairs(title))
        result.push({ id: String(child), title: String(label), group: id });
    else result.push({ id: String(id), title: String(title) });
  }
  if (new Set(result.map((c) => c.id)).size !== result.length)
    throw new Error("源返回了重复章节 ID");
  return result;
}

export function clean(value: any): any {
  if (!value || typeof value !== "object") return value;
  if (value.$fn) return undefined;
  if (value instanceof Map)
    return {
      $map: [...value.entries()].map(([key, entry]) => [key, clean(entry)]),
    };
  if (Array.isArray(value)) return value.map(clean);
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, clean(v)]),
  );
}

export const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
