import { app, type BrowserWindow } from "electron";
import { IPC_CHANNELS, ONLINE_COMICS_IPC_CONTRACTS } from "../../shared/ipc";
import { mainWindowSenderVerifier, registerIpcDispatch } from "../ipcRouter";
import type { OnlineComicService } from "./index";

export function registerOnlineComicsIpc(
  getWindow: () => BrowserWindow | null,
  service: OnlineComicService,
) {
  registerIpcDispatch({
    channel: IPC_CHANNELS.onlineComicsCall,
    contract: ONLINE_COMICS_IPC_CONTRACTS,
    verifySender: mainWindowSenderVerifier(getWindow, "无效漫画请求"),
    errorMessage: "无效漫画请求",
    dispatch: (method, args) =>
      (
        service[method as keyof OnlineComicService] as (...a: any[]) => any
      )(...args),
  });
  app.once("will-quit", () => service.close());
}
