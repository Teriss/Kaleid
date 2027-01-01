import type { ComicPreferences } from "../../shared/comic";
import type { ComicBookmark, ComicWork } from "../../shared/types";
import type { ComicArchives } from "../comicArchive";
import type { ComicLibrary } from "../comicLibrary";
import type { LibraryDbContext } from "./db";

export function createComicService(
  ctx: LibraryDbContext,
  comicArchives: ComicArchives,
  comicLibrary: ComicLibrary,
) {
  const comicSessions = new Map<string, string>();

  return {
    comicPages: async (id: string, session?: string) => {
      const media = ctx.item(id);
      if (media.type !== "comic") throw new Error("不是漫画");
      if (session) comicSessions.set(id, session);
      const file = await ctx.authorizedFile(media);
      const manifest = await comicArchives.manifest(file);
      return manifest.pages.map((entry, index) => ({
        id: entry.name.replaceAll("\\", "/"),
        name: entry.name,
        ...manifest.metrics.get(entry.name),
        url: `media://asset/${id}/page/${index}?v=${media.resourceVersion ?? media.modifiedAt}`,
      }));
    },
    comicPageMetrics: async (id: string, indices: number[]) => {
      const media = ctx.item(id);
      if (
        media.type !== "comic" ||
        !Array.isArray(indices) ||
        indices.length > 12 ||
        indices.some((i) => !Number.isSafeInteger(i) || i < 0)
      )
        throw new Error("无效的漫画页面请求");
      const file = await ctx.authorizedFile(media);
      return Promise.all(
        indices.map(async (index) => ({
          index,
          ...(await comicArchives.dimensions(file, index)),
        })),
      );
    },
    releaseComic: (id: string, session?: string) => {
      if (session && comicSessions.get(id) !== session) return;
      comicSessions.delete(id);
      const media = ctx.item(id);
      if (media.type === "comic") comicArchives.release(media.path);
    },
    comicContext: (id: string) => comicLibrary.context(id),
    comicWorks: () => comicLibrary.works(),
    saveComicWork: (work: ComicWork) => comicLibrary.save(work),
    deleteComicWork: (id: string) => comicLibrary.delete(id),
    saveComicPreferences: (id: string, prefs: ComicPreferences) =>
      comicLibrary.preferences(id, prefs),
    saveComicBookmark: (mark: ComicBookmark) => comicLibrary.bookmark(mark),
    deleteComicBookmark: (id: string) => comicLibrary.deleteBookmark(id),
  };
}
