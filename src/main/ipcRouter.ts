import {
  BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import type { z } from "zod";
import {
  type IpcArgsSchema,
  type IpcContractMap,
  IpcValidationError,
  parseIpcArgs,
  validateContractMethod,
} from "../shared/ipc";

export type IpcSenderEvent = IpcMainInvokeEvent | IpcMainEvent;
export type IpcTrustVerifier<TContext = void> = (
  event: IpcSenderEvent,
) => TContext;

export function mainWindowSenderVerifier(
  getWindow: () => BrowserWindow | null,
  deniedMessage = "无效调用来源",
): IpcTrustVerifier<BrowserWindow> {
  return (event) => {
    const win = getWindow();
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error(deniedMessage);
    }
    return win;
  };
}

export function anyWindowMainFrameVerifier(
  deniedMessage = "无效调用来源",
): IpcTrustVerifier<BrowserWindow> {
  return (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || event.senderFrame !== event.sender.mainFrame) {
      throw new Error(deniedMessage);
    }
    return win;
  };
}

export function normalizeIpcError(error: unknown): Error {
  if (error instanceof IpcValidationError) {
    return new Error(error.message);
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

export interface DirectRouteDefinition<
  TSchema extends IpcArgsSchema = IpcArgsSchema,
  TContext = void,
  TResult = unknown,
> {
  schema: TSchema;
  errorMessage?: string;
  verifySender?: IpcTrustVerifier<TContext>;
  handler: (
    args: z.infer<TSchema>,
    context: TContext,
    event: IpcMainInvokeEvent,
  ) => TResult | Promise<TResult>;
}

export interface IpcRouterOptions<TContext = void> {
  verifySender: IpcTrustVerifier<TContext>;
  routes: Record<string, DirectRouteDefinition<any, TContext, any>>;
}

/**
 * Register a cohesive group of direct `ipcMain.handle` routes with centralized
 * sender trust verification, Zod argument validation, and error normalization.
 */
export function registerIpcRouter<TContext = void>(
  options: IpcRouterOptions<TContext>,
) {
  const channels = Object.keys(options.routes);
  for (const channel of channels) {
    const route = options.routes[channel];
    ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
      try {
        const verifier = route.verifySender ?? options.verifySender;
        const context = verifier(event);
        const args = parseIpcArgs(
          route.schema,
          rawArgs,
          channel,
          undefined,
          route.errorMessage,
        );
        return await route.handler(args, context, event);
      } catch (error) {
        if (!(error instanceof IpcValidationError)) {
          console.error(`[ipc] ${channel} failed:`, error);
        }
        throw normalizeIpcError(error);
      }
    });
  }
  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
  };
}

export interface IpcDispatchOptions<
  TContract extends IpcContractMap<string>,
  TContext = void,
> {
  channel: string;
  contract: TContract;
  verifySender: IpcTrustVerifier<TContext>;
  /**
   * `"tuple"` matches `(event, method, argsArray)` (used by `media:call`,
   * `music:call`, `comic:call`, `novel:call`).
   * `"spread"` matches `(event, method, ...args)` (used by `video:call`).
   */
  wireFormat?: "tuple" | "spread";
  errorMessage?: string;
  beforeValidate?: (
    method: unknown,
    rawArgs: unknown,
    context: TContext,
    event: IpcMainInvokeEvent,
  ) => void;
  dispatch: (
    method: keyof TContract & string,
    args: readonly unknown[],
    context: TContext,
    event: IpcMainInvokeEvent,
  ) => unknown | Promise<unknown>;
}

/**
 * Register a multiplexed `ipcMain.handle` channel with centralized sender
 * verification, method allow-listing, and per-method Zod tuple validation.
 */
export function registerIpcDispatch<
  TContract extends IpcContractMap<string>,
  TContext = void,
>(options: IpcDispatchOptions<TContract, TContext>) {
  const wireFormat = options.wireFormat ?? "tuple";
  ipcMain.handle(options.channel, async (event, method: unknown, ...rest: unknown[]) => {
    try {
      const context = options.verifySender(event);
      const rawArgs = wireFormat === "spread" ? rest : rest[0];
      options.beforeValidate?.(method, rawArgs, context, event);
      const validated = validateContractMethod(
        options.contract,
        options.channel,
        method,
        rawArgs,
        options.errorMessage,
      );
      return await options.dispatch(
        validated.method as keyof TContract & string,
        validated.args as readonly unknown[],
        context,
        event,
      );
    } catch (error) {
      if (!(error instanceof IpcValidationError)) {
        console.error(
          `[ipc] ${options.channel} (${String(method)}) failed:`,
          error,
        );
      }
      throw normalizeIpcError(error);
    }
  });
  return () => {
    ipcMain.removeHandler(options.channel);
  };
}

export interface IpcEventOptions<
  TSchema extends IpcArgsSchema,
  TContext = void,
> {
  channel: string;
  schema: TSchema;
  verifySender: IpcTrustVerifier<TContext>;
  handler: (
    args: z.infer<TSchema>,
    context: TContext,
    event: IpcMainEvent,
  ) => void;
}

/**
 * Register a one-way `ipcMain.on` listener with sender verification and
 * runtime Zod argument validation.
 */
export function registerIpcEvent<
  TSchema extends IpcArgsSchema,
  TContext = void,
>(options: IpcEventOptions<TSchema, TContext>) {
  const listener = (event: IpcMainEvent, ...rawArgs: unknown[]) => {
    let context: TContext;
    try {
      context = options.verifySender(event);
    } catch {
      return;
    }
    const parsed = options.schema.safeParse(rawArgs);
    if (!parsed.success) return;
    try {
      const result: unknown = options.handler(parsed.data, context, event);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch((error) => {
          console.error(`[ipc] event ${options.channel} failed:`, error);
        });
      }
    } catch (error) {
      console.error(`[ipc] event ${options.channel} failed:`, error);
    }
  };
  ipcMain.on(options.channel, listener);
  return () => {
    ipcMain.removeListener(options.channel, listener);
  };
}
