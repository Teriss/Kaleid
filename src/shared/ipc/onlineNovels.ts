import { z } from "zod";
import type { OnlineNovelsIpcMethod } from "./channels";
import {
  downloadActionSchema,
  finiteNumberSchema,
  type IpcContractMap,
  noArgsSchema,
  nonEmptyStringSchema,
  progressSchema,
} from "./contract";

export const onlineNovelRefSchema = z.looseObject({
  sourceId: nonEmptyStringSchema,
  novelId: nonEmptyStringSchema,
});

export const onlineNovelChapterRefSchema = z.looseObject({
  sourceId: nonEmptyStringSchema,
  novelId: nonEmptyStringSchema,
  chapterId: nonEmptyStringSchema,
});

export const novelHubListSchema = z.enum(["shelf", "readLater", "following"]);

export const ONLINE_NOVELS_IPC_CONTRACTS = {
  sources: noArgsSchema,
  settings: z.tuple([nonEmptyStringSchema, z.record(z.string(), z.unknown())]),
  repositories: noArgsSchema,
  openAddress: z.tuple([nonEmptyStringSchema]),
  install: z.tuple([nonEmptyStringSchema]),
  importFile: noArgsSchema,
  checkUpdates: noArgsSchema,
  update: z.tuple([nonEmptyStringSchema]),
  uninstall: z.tuple([nonEmptyStringSchema]),
  login: z.tuple([nonEmptyStringSchema, z.string(), z.string()]),
  logout: z.tuple([nonEmptyStringSchema]),
  webLogin: z.tuple([nonEmptyStringSchema]),
  search: z.tuple([nonEmptyStringSchema, z.string(), finiteNumberSchema]),
  discover: z.tuple([
    nonEmptyStringSchema,
    z.enum(["latest", "popular"]),
    finiteNumberSchema,
  ]),
  details: z.tuple([onlineNovelRefSchema, z.boolean().optional()]),
  library: z.tuple([
    z.enum(["shelf", "readLater", "following", "history", "downloads"]),
  ]),
  removeHistory: z.tuple([onlineNovelRefSchema.optional()]),
  hubSet: z.tuple([novelHubListSchema, onlineNovelRefSchema, z.boolean()]),
  following: noArgsSchema,
  checkFollowing: z.tuple([onlineNovelRefSchema.optional()]),
  reader: z.tuple([onlineNovelChapterRefSchema]),
  saveProgress: z.tuple([
    onlineNovelChapterRefSchema,
    progressSchema,
    finiteNumberSchema.optional(),
  ]),
  bookmark: z.tuple([onlineNovelChapterRefSchema, progressSchema]),
  deleteBookmark: z.tuple([onlineNovelRefSchema, nonEmptyStringSchema]),
  downloads: noArgsSchema,
  enqueue: z.tuple([onlineNovelRefSchema, z.array(nonEmptyStringSchema)]),
  retryFailed: noArgsSchema,
  getDownloadConcurrency: noArgsSchema,
  setDownloadConcurrency: z.tuple([finiteNumberSchema]),
  downloadAction: z.tuple([nonEmptyStringSchema, downloadActionSchema]),
  downloadDirectory: z.tuple([z.boolean().optional()]),
  revealDownload: z.tuple([nonEmptyStringSchema]),
  exportQuote: z.tuple([onlineNovelRefSchema]),
  exportEpub: z.tuple([nonEmptyStringSchema]),
  clearCache: noArgsSchema,
} as const satisfies IpcContractMap<OnlineNovelsIpcMethod>;
