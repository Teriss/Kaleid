import { z } from "zod";
import type { MusicIpcMethod } from "./channels";
import {
  finiteNumberSchema,
  type IpcContractMap,
  noArgsSchema,
  nonEmptyStringSchema,
} from "./contract";

const musicProviderSchema = z.enum([
  "netease",
  "qq",
  "kugou",
  "bodian",
  "ytm",
  "spotify",
]);

const musicSavePlaylistInputSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().refine((value) => value.trim().length > 0, {
    message: "歌单名称不能为空",
  }),
  songIds: z.array(z.string()).max(100_000),
});

const musicSaveAIInputSchema = z.object({
  provider: z.enum(["gemini", "openai"]),
  url: z.string(),
  model: z.string(),
  key: z.string(),
});

const musicSaveNavidromeInputSchema = z.object({
  url: z.string(),
  username: z.string(),
  password: z.string(),
});

const musicProxyInitSchema = z
  .object({
    method: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
  })
  .optional();

const musicHttpInitSchema = z
  .object({
    method: z.string().optional(),
    body: z.string().optional(),
  })
  .optional();

export const MUSIC_COMMAND_NAMES = [
  "play",
  "pause",
  "toggle",
  "next",
  "previous",
  "seek",
  "expand",
  "close",
  "favorite",
  "repeat",
  "order",
  "volume",
  "mute",
  "queue",
] as const;

export const musicCommandArgsSchema = z.tuple([
  z.enum(MUSIC_COMMAND_NAMES),
  finiteNumberSchema.optional(),
]);

export const musicPublishArgsSchema = z.tuple([z.record(z.string(), z.unknown())]);
export const musicWindowPinArgsSchema = z.tuple([z.boolean().optional()]);
export const musicWindowInteractionArgsSchema = z.tuple([z.boolean()]);

export const MUSIC_IPC_CONTRACTS = {
  upgrade: noArgsSchema,
  playlists: noArgsSchema,
  savePlaylist: z.tuple([musicSavePlaylistInputSchema]),
  deletePlaylist: z.tuple([nonEmptyStringSchema]),
  favorite: z.tuple([nonEmptyStringSchema, z.boolean()]),
  opened: z.tuple([nonEmptyStringSchema]),
  special: z.tuple([
    z.enum(["favorites", "recent"]),
    finiteNumberSchema.optional(),
    finiteNumberSchema.optional(),
  ]),
  aiConfig: noArgsSchema,
  saveAI: z.tuple([musicSaveAIInputSchema]),
  generateTheme: z.tuple([z.string(), z.string()]),
  models: noArgsSchema,
  downloadModel: z.tuple([nonEmptyStringSchema]),
  navidromeConfig: noArgsSchema,
  saveNavidrome: z.tuple([musicSaveNavidromeInputSchema]),
  navidrome: z.tuple([
    nonEmptyStringSchema,
    z.record(z.string(), z.unknown()).optional(),
  ]),
  proxy: z.tuple([nonEmptyStringSchema, musicProxyInitSchema]),
  http: z.tuple([
    z.enum(["netease", "qq"]),
    nonEmptyStringSchema,
    musicHttpInitSchema,
  ]),
  authSessions: noArgsSchema,
  request: z.tuple([
    musicProviderSchema,
    nonEmptyStringSchema,
    z.record(z.string(), z.unknown()).optional(),
  ]),
  resource: z.tuple([nonEmptyStringSchema, nonEmptyStringSchema]),
  saveCatalog: z.tuple([z.array(z.record(z.string(), z.unknown()))]),
  items: z.tuple([z.array(z.string())]),
  session: noArgsSchema,
  saveSession: z.tuple([
    z.record(z.string(), z.unknown()),
    z.array(z.record(z.string(), z.unknown())).optional(),
  ]),
  window: z.tuple([z.enum(["mini", "close-mini"])]),
} as const satisfies IpcContractMap<MusicIpcMethod>;
