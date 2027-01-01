import { z } from "zod";
import { IPC_CHANNELS } from "./channels";
import {
  coordinateSchema,
  type IpcArgsSchema,
  noArgsSchema,
  nonEmptyStringSchema,
} from "./contract";

export const updatePackageIdSchema = z
  .string()
  .regex(/^(?:pending\/)?[^\\/]+\.(?:exe|msi)$/i, "无效的安装包标识");

export const mainWindowCommandSchema = z.enum([
  "minimize",
  "toggle-maximize",
  "close",
]);

export const mainWindowDragSchema = z.object({
  phase: z.enum(["begin", "update", "end"]),
  x: coordinateSchema,
  y: coordinateSchema,
});

export const APP_IPC_CONTRACTS = {
  [IPC_CHANNELS.appTheme]: noArgsSchema,
  [IPC_CHANNELS.appUpdateState]: noArgsSchema,
  [IPC_CHANNELS.appUpdatePackages]: noArgsSchema,
  [IPC_CHANNELS.appUpdatePackageDelete]: z.tuple([updatePackageIdSchema]),
  [IPC_CHANNELS.appUpdateCheck]: noArgsSchema,
  [IPC_CHANNELS.appUpdateDownload]: noArgsSchema,
  [IPC_CHANNELS.appUpdateIgnore]: z.tuple([nonEmptyStringSchema]),
  [IPC_CHANNELS.appUpdateInstall]: noArgsSchema,
  [IPC_CHANNELS.appWindowState]: noArgsSchema,
  [IPC_CHANNELS.appWindowChromePointer]: noArgsSchema,
  [IPC_CHANNELS.appWindowCommand]: z.tuple([mainWindowCommandSchema]),
  [IPC_CHANNELS.appWindowDrag]: z.tuple([mainWindowDragSchema]),
} as const satisfies Record<string, IpcArgsSchema>;

export type AppIpcChannel = keyof typeof APP_IPC_CONTRACTS;
