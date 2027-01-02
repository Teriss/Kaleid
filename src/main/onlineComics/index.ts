import { app, type BrowserWindow } from "electron";
import type { NetworkProxyManager } from "../networkProxy";
import type {
  ComicHubList,
  ComicHubRef,
  ComicPageLoadOptions,
  OnlineChapterRef,
  OnlineComicRef,
  OnlineComicsAPI,
} from "../../shared/onlineComics";
import type {
  ComicBookmark,
  OnlineChangeEvent,
  Progress,
} from "../../shared/types";
import { createChangeSender, type ChangeSender } from "../onlineChange";
import { getOrOpenUnifiedDatabase, type UnifiedDatabase } from "../db";
import { OnlineComicStore } from "./store";
import { ComicSourceRegistry } from "./sourceRegistry";
import { ComicSessionAuth } from "./sessionAuth";
import { ComicHubController } from "./hub";
import { ComicDownloadManager } from "./downloads";
import { registerOnlineComicsIpc } from "./ipc";

export class OnlineComicService implements Omit<
  OnlineComicsAPI,
  "onChange" | "onUI"
> {
  readonly store: OnlineComicStore;
  private closed = false;
  private readonly change: ChangeSender;
  private readonly registry: ComicSourceRegistry;
  private readonly auth: ComicSessionAuth;
  private readonly hubController: ComicHubController;
  private readonly downloadManager: ComicDownloadManager;

  constructor(
    getWindow: () => BrowserWindow | null,
    here: string,
    readonly root: string,
    networkProxy: NetworkProxyManager,
    unifiedDb?: UnifiedDatabase,
  ) {
    this.store = new OnlineComicStore(
      unifiedDb ?? getOrOpenUnifiedDatabase(root),
    );
    this.change = createChangeSender((event) => {
      if (!this.closed) getWindow()?.webContents.send("comic:change", event);
    });
    const onChanged = (event?: OnlineChangeEvent) => this.change.send(event);
    const isClosed = () => this.closed;

    this.registry = new ComicSourceRegistry({
      getWindow,
      here,
      store: this.store,
      networkProxy,
      getAuth: () => this.auth,
      onUnloadSource: (source) => this.hubController.onUnloadSource(source),
      pauseDownload: (id) => this.downloadManager.downloadAction(id, "pause"),
      resumeDownload: (id) => this.downloadManager.downloadAction(id, "resume"),
      isClosed,
      onChanged: () => onChanged(),
    });
    this.hubController = new ComicHubController({
      here,
      store: this.store,
      registry: this.registry,
      onChanged: () => onChanged(),
    });
    this.downloadManager = new ComicDownloadManager({
      root,
      getWindow,
      store: this.store,
      registry: this.registry,
      getDetails: (ref) => this.hubController.details(ref),
      loadChapter: (ref) => this.hubController.loadChapter(ref),
      isClosed,
      onChanged,
    });
    this.auth = new ComicSessionAuth({
      getWindow,
      networkProxy,
      sourcesMap: this.registry.sourcesMap,
      sourceAbort: this.registry.sourceAbort,
      initialized: this.registry.initialized,
      getDownloadJob: (id) => this.downloadManager.jobs.get(id),
      isBackgroundSource: (id) =>
        this.hubController.backgroundSources.has(id),
      ready: this.registry.ready,
      rpc: this.registry.rpc,
      save: this.registry.save,
      assetURL: this.hubController.assetURL,
      onChanged: () => onChanged(),
    });

    this.downloadManager.initializeOnStartup();
  }

  sources = () => this.registry.sources();
  repositories = () => this.registry.repositories();
  repository = (address: string) => this.registry.repository(address);
  openAddress = (address: string) => this.registry.openAddress(address);
  removeRepository = (url: string) => this.registry.removeRepository(url);
  install = (url: string) => this.registry.install(url);
  importFile = () => this.registry.importFile();
  enable = (id: string, enabled: boolean) => this.registry.enable(id, enabled);
  uninstall = (id: string) => this.registry.uninstall(id);
  checkUpdates = () => this.registry.checkUpdates();
  update = (id: string) => this.registry.update(id);
  settings = (id: string, values: Record<string, unknown>) =>
    this.registry.settings(id, values);
  settingAction = (id: string, key: string) =>
    this.registry.settingAction(id, key);
  search = (
    id: string,
    keyword: string,
    options: unknown[],
    page: number,
    next?: string | null,
    extra?: ComicPageLoadOptions,
  ) => this.hubController.search(id, keyword, options, page, next, extra);
  explore = (
    id: string,
    index: number,
    page: number,
    next?: string | null,
    extra?: ComicPageLoadOptions,
  ) => this.hubController.explore(id, index, page, next, extra);
  category = (
    id: string,
    category: string,
    param: any,
    options: unknown[],
    page: number,
    next?: string | null,
  ) => this.hubController.category(id, category, param, options, page, next);
  categories = (id: string) => this.hubController.categories(id);
  ranking = (id: string, option: string, page: number, next?: string | null) =>
    this.hubController.ranking(id, option, page, next);
  thumbnails = (ref: OnlineComicRef, next: string | null = null) =>
    this.hubController.thumbnails(ref, next);
  details = (ref: OnlineComicRef, refresh = false) =>
    this.hubController.details(ref, refresh);
  tagTarget = (ref: OnlineComicRef, namespace: string, tag: string) =>
    this.hubController.tagTarget(ref, namespace, tag);
  favorite = (ref: OnlineComicRef, value: boolean) =>
    this.hubController.favorite(ref, value);
  library = (section: "shelf" | "history" | "downloads") =>
    this.hubController.library(section);
  removeHistory = (ref?: OnlineComicRef) =>
    this.hubController.removeHistory(ref);
  hubList = (list: ComicHubList) => this.hubController.hubList(list);
  hubSet = (list: ComicHubList, ref: ComicHubRef, value: boolean) =>
    this.hubController.hubSet(list, ref, value);
  following = () => this.hubController.following();
  checkFollowing = (only?: OnlineComicRef) =>
    this.hubController.checkFollowing(only);
  login = (id: string, kind: string, values: string[]) =>
    this.auth.login(id, kind, values);
  logout = (id: string) => this.auth.logout(id);
  respondUI = (id: string, value: unknown) => this.auth.respondUI(id, value);
  readerItem = (ref: OnlineChapterRef) => this.hubController.readerItem(ref);
  pages = (ref: OnlineChapterRef, sessionId?: string) =>
    this.hubController.pages(ref, sessionId);
  context = (ref: OnlineChapterRef) => this.hubController.context(ref);
  saveProgress = (ref: OnlineChapterRef, progress: Progress) =>
    this.hubController.saveProgress(ref, progress);
  preferences = (ref: OnlineComicRef, preferences: any) =>
    this.hubController.preferences(ref, preferences);
  bookmark = (ref: OnlineChapterRef, bookmark: ComicBookmark) =>
    this.hubController.bookmark(ref, bookmark);
  deleteBookmark = (id: string) => this.hubController.deleteBookmark(id);
  release = (ref: OnlineChapterRef, sessionId?: string) =>
    this.hubController.release(ref, sessionId);
  clearCache = () => this.downloadManager.clearCache();
  resource = (request: Request) => this.downloadManager.resource(request);
  downloads = () => this.downloadManager.downloads();
  revealDownload = (id: string) => this.downloadManager.revealDownload(id);
  downloadDirectory = (choose = false) =>
    this.downloadManager.downloadDirectory(choose);
  enqueue = (ref: OnlineComicRef, chapterIds: (string | null)[]) =>
    this.downloadManager.enqueue(ref, chapterIds);
  downloadAction = (
    id: string,
    action: "pause" | "resume" | "cancel" | "delete",
  ) => this.downloadManager.downloadAction(id, action);

  close() {
    if (this.closed) return;
    this.closed = true;
    this.change.dispose();
    this.hubController.close();
    this.downloadManager.close();
    this.auth.close();
    this.registry.close();
    this.store.close();
  }
}

export function installOnlineComics(
  getWindow: () => BrowserWindow | null,
  here: string,
  networkProxy: NetworkProxyManager,
  unifiedDb?: UnifiedDatabase,
) {
  const service = new OnlineComicService(
    getWindow,
    here,
    app.getPath("userData"),
    networkProxy,
    unifiedDb,
  );
  registerOnlineComicsIpc(getWindow, service);
  return service;
}
