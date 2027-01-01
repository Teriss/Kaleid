import { z } from "zod";
import type { OnlineComicsIpcMethod } from "./channels";
import {
  comicBookmarkSchema,
  comicPreferencesSchema,
  downloadActionSchema,
  finiteNumberSchema,
  type IpcContractMap,
  noArgsSchema,
  nonEmptyStringSchema,
  progressSchema,
} from "./contract";

export const onlineComicRefSchema = z.looseObject({
  sourceId: nonEmptyStringSchema,
  comicId: nonEmptyStringSchema,
});

export const onlineChapterRefSchema = z.looseObject({
  sourceId: nonEmptyStringSchema,
  comicId: nonEmptyStringSchema,
  chapterId: z.string().nullable(),
});

export const comicHubListSchema = z.enum(["readLater", "following"]);

export const comicHubRefSchema = z.discriminatedUnion("kind", [
  z.looseObject({
    kind: z.literal("local"),
    mediaId: nonEmptyStringSchema,
  }),
  z.looseObject({
    kind: z.literal("online"),
    sourceId: nonEmptyStringSchema,
    comicId: nonEmptyStringSchema,
  }),
]);

const comicPageLoadOptionsSchema = z
  .looseObject({
    cursorOnly: z.boolean().optional(),
    seek: z
      .object({
        kind: z.enum(["seek", "jump"]),
        value: z.string(),
      })
      .optional(),
  })
  .optional();

export const ONLINE_COMICS_IPC_CONTRACTS = {
  sources: noArgsSchema,
  repositories: noArgsSchema,
  repository: z.tuple([nonEmptyStringSchema]),
  openAddress: z.tuple([nonEmptyStringSchema]),
  removeRepository: z.tuple([nonEmptyStringSchema]),
  install: z.tuple([nonEmptyStringSchema]),
  importFile: noArgsSchema,
  enable: z.tuple([nonEmptyStringSchema, z.boolean()]),
  uninstall: z.tuple([nonEmptyStringSchema]),
  checkUpdates: noArgsSchema,
  update: z.tuple([nonEmptyStringSchema]),
  settings: z.tuple([nonEmptyStringSchema, z.record(z.string(), z.unknown())]),
  settingAction: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  search: z.tuple([
    nonEmptyStringSchema,
    z.string(),
    z.array(z.unknown()),
    finiteNumberSchema,
    z.string().nullable().optional(),
    comicPageLoadOptionsSchema,
  ]),
  explore: z.tuple([
    nonEmptyStringSchema,
    finiteNumberSchema,
    finiteNumberSchema,
    z.string().nullable().optional(),
    comicPageLoadOptionsSchema,
  ]),
  category: z.tuple([
    nonEmptyStringSchema,
    z.string(),
    z.unknown(),
    z.array(z.unknown()),
    finiteNumberSchema,
    z.string().nullable().optional(),
  ]),
  categories: z.tuple([nonEmptyStringSchema]),
  ranking: z.tuple([
    nonEmptyStringSchema,
    z.string(),
    finiteNumberSchema,
    z.string().nullable().optional(),
  ]),
  details: z.tuple([onlineComicRefSchema, z.boolean().optional()]),
  tagTarget: z.tuple([onlineComicRefSchema, z.string(), z.string()]),
  thumbnails: z.tuple([onlineComicRefSchema, z.string().nullable().optional()]),
  login: z.tuple([nonEmptyStringSchema, z.string(), z.array(z.string())]),
  logout: z.tuple([nonEmptyStringSchema]),
  favorite: z.tuple([onlineComicRefSchema, z.boolean()]),
  library: z.tuple([z.enum(["shelf", "history", "downloads"])]),
  removeHistory: z.tuple([onlineComicRefSchema.optional()]),
  hubList: z.tuple([comicHubListSchema]),
  hubSet: z.tuple([comicHubListSchema, comicHubRefSchema, z.boolean()]),
  following: noArgsSchema,
  checkFollowing: z.tuple([onlineComicRefSchema.optional()]),
  readerItem: z.tuple([onlineChapterRefSchema]),
  pages: z.tuple([onlineChapterRefSchema, z.string().optional()]),
  context: z.tuple([onlineChapterRefSchema]),
  saveProgress: z.tuple([onlineChapterRefSchema, progressSchema]),
  preferences: z.tuple([onlineComicRefSchema, comicPreferencesSchema]),
  bookmark: z.tuple([onlineChapterRefSchema, comicBookmarkSchema]),
  deleteBookmark: z.tuple([nonEmptyStringSchema]),
  release: z.tuple([onlineChapterRefSchema, z.string().optional()]),
  downloads: noArgsSchema,
  enqueue: z.tuple([onlineComicRefSchema, z.array(z.string().nullable())]),
  downloadAction: z.tuple([nonEmptyStringSchema, downloadActionSchema]),
  downloadDirectory: z.tuple([z.boolean().optional()]),
  revealDownload: z.tuple([nonEmptyStringSchema]),
  respondUI: z.tuple([nonEmptyStringSchema, z.unknown()]),
} as const satisfies IpcContractMap<OnlineComicsIpcMethod>;
