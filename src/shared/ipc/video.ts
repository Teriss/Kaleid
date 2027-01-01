import { z } from "zod";
import type { VideoCallMethod } from "./channels";
import {
  coordinateSchema,
  finiteNumberSchema,
  hexMediaIdSchema,
  type IpcContractMap,
  noArgsSchema,
  nonEmptyStringSchema,
  sessionIdSchema,
  sortOrderSchema,
  surfaceCoordinateSchema,
} from "./contract";

const videoEdgeSchema = z.enum(["", "n", "s", "w", "e", "nw", "ne", "sw", "se"]);

export const videoOpenRequestSchema = z.looseObject({
  mediaId: hexMediaIdSchema,
  sessionId: sessionIdSchema,
  autoPlay: z.boolean(),
  fromStart: z.boolean().optional(),
  presentation: z.enum(["card", "embedded"]).optional(),
});

export const videoWindowGestureSchema = z.object({
  type: z.enum(["begin", "update", "end"]),
  x: coordinateSchema,
  y: coordinateSchema,
  edge: videoEdgeSchema.optional(),
});

export const videoBoundsSchema = z.object({
  x: surfaceCoordinateSchema,
  y: surfaceCoordinateSchema,
  width: surfaceCoordinateSchema,
  height: surfaceCoordinateSchema,
  visible: z.boolean(),
});

export const videoCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("preview"),
    value: z
      .object({
        start: finiteNumberSchema,
        end: finiteNumberSchema,
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("pause"),
    value: z.boolean(),
  }),
  z.object({
    type: z.literal("seek"),
    value: finiteNumberSchema,
    relative: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("preferences"),
    value: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("track"),
    kind: z.enum(["audio", "sub"]),
    id: z.union([finiteNumberSchema, z.literal("no")]),
  }),
  z.object({
    type: z.literal("fullscreen"),
    value: z.boolean(),
  }),
]);

export const videoExportRequestSchema = z.object({
  sessionId: sessionIdSchema,
  mediaId: hexMediaIdSchema,
  start: finiteNumberSchema,
  end: finiteNumberSchema,
  format: z.enum(["mp4", "gif"]),
  audio: z.boolean(),
  gifWidth: z.union([z.literal(320), z.literal(480), z.literal(640)]),
  gifFps: z.union([z.literal(10), z.literal(15), z.literal(24)]),
});

export const videoOverlayRegionSchema = z.object({
  x: surfaceCoordinateSchema,
  y: surfaceCoordinateSchema,
  width: surfaceCoordinateSchema.nonnegative(),
  height: surfaceCoordinateSchema.nonnegative(),
});

export const videoOverlayStateSchema = z.object({
  visible: z.boolean(),
  regions: z.array(videoOverlayRegionSchema).max(8),
});

export const videoOverlayArgsSchema = z.tuple([videoOverlayStateSchema]);

export const VIDEO_IPC_CONTRACTS = {
  open: z.tuple([videoOpenRequestSchema]),
  close: z.tuple([z.string()]),
  windowGesture: z.tuple([z.string(), videoWindowGestureSchema]),
  present: z.tuple([
    z.string(),
    z.enum(["card", "embedded", "floating"]),
    z.enum(["manual", "automatic"]).optional(),
  ]),
  pin: z.tuple([z.string(), z.boolean()]),
  musicFocus: noArgsSchema,
  audioFocusAck: z.tuple([finiteNumberSchema]),
  command: z.tuple([z.string(), videoCommandSchema]),
  bounds: z.tuple([z.string(), videoBoundsSchema]),
  subtitle: z.tuple([z.string()]),
  queue: z.tuple([nonEmptyStringSchema, sortOrderSchema]),
  export: z.tuple([videoExportRequestSchema]),
  exports: noArgsSchema,
  cancelExport: z.tuple([nonEmptyStringSchema]),
  revealExport: z.tuple([nonEmptyStringSchema]),
} as const satisfies IpcContractMap<VideoCallMethod>;
