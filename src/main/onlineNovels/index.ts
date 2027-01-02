import { app, type BrowserWindow } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { NetworkProxyManager } from "../networkProxy";
import type { OnlineChangeEvent, Progress } from "../../shared/types";
import type {
  NovelHubList,
  NovelSourceId,
  OnlineNovelChapterRef,
  OnlineNovelRef,
} from "../../shared/onlineNovels";
import { createChangeSender, type ChangeSender } from "../onlineChange";
import { getOrOpenUnifiedDatabase, type UnifiedDatabase } from "../db";
import { NovelStore } from "./store";
import { NovelSessionAuth } from "./sessionAuth";
import { NovelSourceRegistry } from "./sourceRegistry";
import { NovelHubController } from "./hub";
import { NovelDownloadManager } from "./downloads";
import { registerOnlineNovelsIpc } from "./ipc";

export class OnlineNovelService {
  readonly root: string;
  readonly store: NovelStore;
  private closed = false;
  private readonly change: ChangeSender;
  private readonly registry: NovelSourceRegistry;
  private readonly auth: NovelSessionAuth;
  private readonly hubController: NovelHubController;
  private readonly downloadManager: NovelDownloadManager;

  constructor(
    getWindow: () => BrowserWindow | null,
    userData: string,
    networkProxy: NetworkProxyManager,
    unifiedDb?: UnifiedDatabase,
  ) {
    this.root = path.join(userData, "novel-online");
    mkdirSync(this.root, { recursive: true });
    this.store = new NovelStore(
      unifiedDb ?? getOrOpenUnifiedDatabase(userData),
    );
    this.change = createChangeSender((event) => {
      if (!this.closed) getWindow()?.webContents.send("novel:change", event);
    });
    const onChanged = (event?: OnlineChangeEvent) => this.change.send(event);
    const isClosed = () => this.closed;

    this.registry = new NovelSourceRegistry({
      getWindow,
      store: this.store,
      networkProxy,
      getAuth: () => this.auth,
      onChanged: () => onChanged(),
      onBeforeUninstall: (id) => this.downloadManager.pauseSourceDownloads(id),
    });
    this.auth = new NovelSessionAuth({
      getWindow,
      networkProxy,
      sourcesById: this.registry.sourcesById,
      isClosed,
      onChanged: () => onChanged(),
    });
    this.hubController = new NovelHubController({
      getWindow,
      store: this.store,
      registry: this.registry,
      isClosed,
      onChanged: () => onChanged(),
      getBundle: (ref) => this.downloadManager.bundle(ref),
    });
    this.downloadManager = new NovelDownloadManager({
      root: this.root,
      getWindow,
      store: this.store,
      registry: this.registry,
      auth: this.auth,
      getDetails: (ref) => this.hubController.details(ref),
      isClosed,
      onChanged,
    });

    this.registry.hydrateSavedSources();
    this.downloadManager.initializeOnStartup();
  }

  request(id: NovelSourceId, url: string, init: RequestInit = {}) {
    return this.auth.request(id, url, init);
  }
  sources() {
    return this.registry.sources();
  }
  settings(
    id: NovelSourceId,
    value: { enabled?: boolean; apiNode?: string; [key: string]: unknown },
  ) {
    return this.registry.settings(id, value);
  }
  login(id: NovelSourceId, email: string, password: string) {
    return this.registry.login(id, email, password);
  }
  logout(id: NovelSourceId) {
    return this.registry.logout(id);
  }
  webLogin(id: NovelSourceId) {
    return this.auth.webLogin(id);
  }
  repositories() {
    return this.registry.repositories();
  }
  openAddress(address: string) {
    return this.registry.openAddress(address);
  }
  install(address: string) {
    return this.registry.install(address);
  }
  importFile() {
    return this.registry.importFile();
  }
  checkUpdates() {
    return this.registry.checkUpdates();
  }
  update(id: NovelSourceId) {
    return this.registry.update(id);
  }
  uninstall(id: NovelSourceId) {
    return this.registry.uninstall(id);
  }
  search(id: NovelSourceId, keyword: string, page: number) {
    return this.hubController.search(id, keyword, page);
  }
  discover(id: NovelSourceId, kind: "latest" | "popular", page: number) {
    return this.hubController.discover(id, kind, page);
  }
  details(ref: OnlineNovelRef, refresh = false) {
    return this.hubController.details(ref, refresh);
  }
  library(section: NovelHubList | "history" | "downloads") {
    return this.hubController.library(section);
  }
  removeHistory(ref?: OnlineNovelRef) {
    return this.hubController.removeHistory(ref);
  }
  hubSet(list: NovelHubList, ref: OnlineNovelRef, value: boolean) {
    return this.hubController.hubSet(list, ref, value);
  }
  following() {
    return this.hubController.following();
  }
  checkFollowing(ref?: OnlineNovelRef) {
    return this.hubController.checkFollowing(ref);
  }
  reader(ref: OnlineNovelChapterRef) {
    return this.hubController.reader(ref);
  }
  saveProgress(ref: OnlineNovelChapterRef, progress: Progress, version?: number) {
    return this.hubController.saveProgress(ref, progress, version);
  }
  bookmark(ref: OnlineNovelChapterRef, progress: Progress) {
    return this.hubController.bookmark(ref, progress);
  }
  deleteBookmark(ref: OnlineNovelRef, id: string) {
    return this.hubController.deleteBookmark(ref, id);
  }
  downloads() {
    return this.downloadManager.downloads();
  }
  revealDownload(id: string) {
    return this.downloadManager.revealDownload(id);
  }
  downloadDirectory(choose = false) {
    return this.downloadManager.downloadDirectory(choose);
  }
  enqueue(ref: OnlineNovelRef, chapterIds: string[]) {
    return this.downloadManager.enqueue(ref, chapterIds);
  }
  retryFailed() {
    return this.downloadManager.retryFailed();
  }
  getDownloadConcurrency() {
    return this.downloadManager.getDownloadConcurrency();
  }
  setDownloadConcurrency(value: number) {
    return this.downloadManager.setDownloadConcurrency(value);
  }
  downloadAction(
    id: string,
    action: "pause" | "resume" | "cancel" | "delete",
  ) {
    return this.downloadManager.downloadAction(id, action);
  }
  exportQuote(ref: OnlineNovelRef) {
    return this.hubController.exportQuote(ref);
  }
  exportEpub(quoteId: string) {
    return this.hubController.exportEpub(quoteId);
  }
  resource(request: Request) {
    return this.downloadManager.resource(request);
  }
  clearCache() {
    return this.downloadManager.clearCache();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.change.dispose();
    this.downloadManager.close();
    void this.registry.closeAllRuntimes();
    this.auth.closeWindows();
    this.store.close();
  }
}

export function installOnlineNovels(
  getWindow: () => BrowserWindow | null,
  networkProxy: NetworkProxyManager,
  unifiedDb?: UnifiedDatabase,
) {
  const service = new OnlineNovelService(
    getWindow,
    app.getPath("userData"),
    networkProxy,
    unifiedDb,
  );
  registerOnlineNovelsIpc(getWindow, service);
  return service;
}
