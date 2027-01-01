import { z } from "zod";
import type { MediaIpcMethod } from "./channels";
import {
  boundedIdSchema,
  comicBookmarkSchema,
  comicPreferencesSchema,
  finiteNumberSchema,
  type IpcContractMap,
  mediaQuerySchema,
  mediaTypeSchema,
  noArgsSchema,
  nonEmptyStringSchema,
  progressSchema,
} from "./contract";

const createLibraryInputSchema = z.object({
  name: z
    .string()
    .refine((value) => value.trim().length > 0 && value.length <= 80, {
      message: "无效的媒体库名称",
    }),
  type: mediaTypeSchema,
  roots: z.array(nonEmptyStringSchema).min(1).max(50),
});

const musicSessionSchema = z.looseObject({
  trackId: z.string().optional(),
  queueIds: z.array(z.string()),
  position: finiteNumberSchema,
  volume: finiteNumberSchema,
  muted: z.boolean(),
  repeat: z.enum(["off", "all", "one"]),
  order: z.enum(["sequential", "shuffle"]),
});

const musicPlaylistSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  songIds: z.array(z.string()),
  createdAt: finiteNumberSchema,
  updatedAt: finiteNumberSchema,
});

const musicMetadataCandidateSchema = z.looseObject({
  source: z.enum(["netease", "qq", "kugou", "amll"]),
  remoteId: z.string(),
  title: z.string(),
});

const comicWorkSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  chapterIds: z.array(z.string()),
});

export const MEDIA_IPC_CONTRACTS = {
  chooseFolders: noArgsSchema,
  libraries: noArgsSchema,
  statistics: noArgsSchema,
  createLibrary: z.tuple([createLibraryInputSchema]),
  addRoots: z.tuple([nonEmptyStringSchema, z.array(nonEmptyStringSchema).min(1).max(50)]),
  removeRoot: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  renameLibrary: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  removeLibrary: z.tuple([nonEmptyStringSchema]),
  scan: z.tuple([nonEmptyStringSchema]),
  reconcile: noArgsSchema,
  cancelScan: z.tuple([nonEmptyStringSchema]),
  query: z.tuple([mediaQuerySchema]),
  item: z.tuple([nonEmptyStringSchema]),
  resolveBrowseLocation: z.tuple([nonEmptyStringSchema, z.string().optional()]),
  layoutMetrics: z.tuple([mediaQuerySchema]),
  musicQueueIds: z.tuple([mediaQuerySchema]),
  musicItems: z.tuple([z.array(z.string())]),
  analyzeLoudness: z.tuple([nonEmptyStringSchema]),
  openExternal: z.tuple([nonEmptyStringSchema]),
  copyText: z.tuple([z.string()]),
  copyFiles: z.tuple([z.array(nonEmptyStringSchema)]),
  copyPaths: z.tuple([z.array(nonEmptyStringSchema)]),
  renameFile: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  trashFiles: z.tuple([z.array(nonEmptyStringSchema)]),
  renameFolder: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  folders: z.tuple([z.string().optional()]),
  favorite: z.tuple([nonEmptyStringSchema, z.boolean()]),
  saveProgress: z.tuple([nonEmptyStringSchema, progressSchema]),
  opened: z.tuple([nonEmptyStringSchema]),
  readText: z.tuple([nonEmptyStringSchema, z.string().optional()]),
  lyrics: z.tuple([nonEmptyStringSchema]),
  musicSession: noArgsSchema,
  saveMusicSession: z.tuple([musicSessionSchema]),
  musicPlaylists: noArgsSchema,
  saveMusicPlaylist: z.tuple([musicPlaylistSchema]),
  deleteMusicPlaylist: z.tuple([nonEmptyStringSchema]),
  applyMusicCandidate: z.tuple([
    nonEmptyStringSchema,
    musicMetadataCandidateSchema,
    z.array(z.string()),
  ]),
  restoreMusicMetadata: z.tuple([nonEmptyStringSchema]),
  searchMusicMetadata: z.tuple([nonEmptyStringSchema]),
  comicPages: z.tuple([nonEmptyStringSchema, z.string().optional()]),
  comicPageMetrics: z.tuple([
    nonEmptyStringSchema,
    z.array(z.number().int().nonnegative()),
  ]),
  comicContext: z.tuple([nonEmptyStringSchema]),
  comicWorks: noArgsSchema,
  saveComicWork: z.tuple([comicWorkSchema]),
  deleteComicWork: z.tuple([nonEmptyStringSchema]),
  saveComicPreferences: z.tuple([nonEmptyStringSchema, comicPreferencesSchema]),
  saveComicBookmark: z.tuple([comicBookmarkSchema]),
  deleteComicBookmark: z.tuple([nonEmptyStringSchema]),
  releaseComic: z.tuple([nonEmptyStringSchema, z.string().optional()]),
  setVideoCover: z.tuple([nonEmptyStringSchema, z.string()]),
  reveal: z.tuple([nonEmptyStringSchema]),
  settings: noArgsSchema,
  saveSettings: z.tuple([z.record(z.string(), z.unknown())]),
  clearCache: noArgsSchema,
  removeRecent: z.tuple([boundedIdSchema]),
  clearRecent: noArgsSchema,
} as const satisfies IpcContractMap<MediaIpcMethod>;
