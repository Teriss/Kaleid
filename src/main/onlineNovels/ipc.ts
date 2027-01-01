import { app, type BrowserWindow } from "electron";
import { IPC_CHANNELS, ONLINE_NOVELS_IPC_CONTRACTS } from "../../shared/ipc";
import { mainWindowSenderVerifier, registerIpcDispatch } from "../ipcRouter";
import type { OnlineNovelService } from "./index";

export function registerOnlineNovelsIpc(
  getWindow: () => BrowserWindow | null,
  service: OnlineNovelService,
) {
  registerIpcDispatch({
    channel: IPC_CHANNELS.onlineNovelsCall,
    contract: ONLINE_NOVELS_IPC_CONTRACTS,
    verifySender: mainWindowSenderVerifier(getWindow, "无效小说请求"),
    errorMessage: "无效小说请求",
    dispatch: (method, args) =>
      (
        service[method as keyof OnlineNovelService] as (...a: any[]) => unknown
      ).apply(service, [...args]),
  });
  app.once("will-quit", () => service.close());
}
