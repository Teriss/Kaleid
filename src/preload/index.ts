import { contextBridge, ipcRenderer } from "electron";
import {
  APP_DIRECT_IPC_CHANNELS,
  IPC_CHANNELS,
  IPC_EVENTS,
  MEDIA_IPC_METHODS,
  MUSIC_IPC_METHODS,
  ONLINE_COMICS_IPC_METHODS,
  ONLINE_NOVELS_IPC_METHODS,
  VIDEO_CALL_METHODS,
} from "../shared/ipc/channels";
import type { MusicAPI } from "../shared/music";
import type {
  ComicHubList,
  ComicHubRef,
  OnlineComicRef,
  OnlineComicsAPI,
} from "../shared/onlineComics";
import type { OnlineNovelsAPI } from "../shared/onlineNovels";
import type { AppAPI, OnlineChangeEvent } from "../shared/types";
import type { VideoAPI } from "../shared/video";

function bindTupleDispatch<TMethods extends readonly string[]>(
  channel: string,
  methods: TMethods,
): Record<TMethods[number], (...args: unknown[]) => Promise<unknown>> {
  return Object.fromEntries(
    methods.map((method) => [
      method,
      (...args: unknown[]) => ipcRenderer.invoke(channel, method, args),
    ]),
  ) as Record<TMethods[number], (...args: unknown[]) => Promise<unknown>>;
}

function bindSpreadDispatch<TMethods extends readonly string[]>(
  channel: string,
  methods: TMethods,
): Record<TMethods[number], (...args: unknown[]) => Promise<unknown>> {
  return Object.fromEntries(
    methods.map((method) => [
      method,
      (...args: unknown[]) => ipcRenderer.invoke(channel, method, ...args),
    ]),
  ) as Record<TMethods[number], (...args: unknown[]) => Promise<unknown>>;
}

function bindDirectChannels<TMap extends Record<string, string>>(
  channels: TMap,
): Record<keyof TMap, (...args: unknown[]) => Promise<unknown>> {
  return Object.fromEntries(
    Object.entries(channels).map(([method, channel]) => [
      method,
      (...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
    ]),
  ) as Record<keyof TMap, (...args: unknown[]) => Promise<unknown>>;
}

function listen<TArgs extends unknown[]>(channel: string) {
  return (callback: (...args: TArgs) => void) => {
    const listener = (_event: unknown, ...args: unknown[]) =>
      callback(...(args as TArgs));
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

const video = {
  ...bindSpreadDispatch(IPC_CHANNELS.videoCall, VIDEO_CALL_METHODS),
  overlay: (state: Parameters<VideoAPI["overlay"]>[0]) =>
    ipcRenderer.invoke(IPC_CHANNELS.videoOverlay, state),
  onAudioFocus: listen<[serial: number]>(IPC_EVENTS.videoAudioFocus),
  onExports: listen<[jobs: Parameters<Parameters<VideoAPI["onExports"]>[0]>[0]]>(
    IPC_EVENTS.videoExports,
  ),
  onState: listen<[state: Parameters<Parameters<VideoAPI["onState"]>[0]>[0]]>(
    IPC_EVENTS.videoState,
  ),
  onInput: listen<[action: Parameters<Parameters<VideoAPI["onInput"]>[0]>[0]]>(
    IPC_EVENTS.videoInput,
  ),
} as unknown as VideoAPI;
contextBridge.exposeInMainWorld("video", video);

const onlineNovels = {
  ...bindTupleDispatch(
    IPC_CHANNELS.onlineNovelsCall,
    ONLINE_NOVELS_IPC_METHODS,
  ),
  onChange: listen<[event?: OnlineChangeEvent]>(IPC_EVENTS.onlineNovelsChange),
} as unknown as OnlineNovelsAPI;

const onlineComics = {
  ...bindTupleDispatch(
    IPC_CHANNELS.onlineComicsCall,
    ONLINE_COMICS_IPC_METHODS,
  ),
  onChange: listen<[event?: OnlineChangeEvent]>(IPC_EVENTS.onlineComicsChange),
  onUI: listen<[request: Parameters<Parameters<OnlineComicsAPI["onUI"]>[0]>[0]]>(
    IPC_EVENTS.onlineComicsUI,
  ),
} as unknown as OnlineComicsAPI;

const comicHub: AppAPI["comicHub"] = {
  list: (list: ComicHubList) => onlineComics.hubList(list),
  set: (list: ComicHubList, ref: ComicHubRef, value: boolean) =>
    onlineComics.hubSet(list, ref, value),
  following: () => onlineComics.following(),
  checkFollowing: (ref?: OnlineComicRef) => onlineComics.checkFollowing(ref),
  onChange: (callback: (event?: OnlineChangeEvent) => void) =>
    onlineComics.onChange(callback),
};

const api = {
  ...bindTupleDispatch(IPC_CHANNELS.mediaCall, MEDIA_IPC_METHODS),
  ...bindDirectChannels(APP_DIRECT_IPC_CHANNELS),
  onlineNovels,
  onlineComics,
  comicHub,
  onUpdateState: listen<[state: Parameters<Parameters<AppAPI["onUpdateState"]>[0]>[0]]>(
    IPC_EVENTS.appUpdateState,
  ),
  onWindowState: listen<[state: Parameters<Parameters<AppAPI["onWindowState"]>[0]>[0]]>(
    IPC_EVENTS.appWindowState,
  ),
  onWindowChromePointer: (
    callback: Parameters<AppAPI["onWindowChromePointer"]>[0],
  ) => {
    let active = true;
    const listener = (
      _event: unknown,
      state: Parameters<typeof callback>[0],
    ) => {
      if (active) callback(state);
    };
    ipcRenderer.on(IPC_EVENTS.appWindowChromePointer, listener);
    void ipcRenderer
      .invoke(IPC_CHANNELS.appWindowChromePointer)
      .then((state) => {
        if (active) callback(state);
      })
      .catch(() => {});
    return () => {
      active = false;
      ipcRenderer.removeListener(IPC_EVENTS.appWindowChromePointer, listener);
    };
  },
  onTheme: listen<[theme: "dark" | "light"]>(IPC_EVENTS.appTheme),
  onScan: listen<[status: Parameters<Parameters<AppAPI["onScan"]>[0]>[0]]>(
    IPC_EVENTS.libraryScan,
  ),
  onIndexChange: listen<
    [change: Parameters<Parameters<AppAPI["onIndexChange"]>[0]>[0]]
  >(IPC_EVENTS.libraryIndexChange),
  onHistoryChange: listen<[]>(IPC_EVENTS.libraryHistoryChange),
} as unknown as AppAPI;
contextBridge.exposeInMainWorld("media", api);

const music = {
  ...bindTupleDispatch(IPC_CHANNELS.musicCall, MUSIC_IPC_METHODS),
  publish: (state: unknown) => ipcRenderer.send(IPC_CHANNELS.musicPublish, state),
  command: (command: string, value?: number) =>
    ipcRenderer.send(IPC_CHANNELS.musicCommand, command, value),
  windowSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.musicWindowSnapshot),
  windowInitial: () => null,
  windowBootstrap: () => ipcRenderer.invoke(IPC_CHANNELS.musicWindowBootstrap),
  windowReady: () => ipcRenderer.send(IPC_CHANNELS.musicWindowReady),
  windowPin: (value?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.musicWindowPin, value),
  windowInteraction: (active: boolean) =>
    ipcRenderer.send(IPC_CHANNELS.musicWindowInteraction, active),
  onState: listen<[state: Parameters<Parameters<MusicAPI["onState"]>[0]>[0]]>(
    IPC_EVENTS.musicState,
  ),
  onCommand: listen<[command: string, value?: number]>(IPC_EVENTS.musicCommand),
  onWindowPointer: listen<[inside: boolean]>(IPC_EVENTS.musicWindowPointer),
} as unknown as MusicAPI;
contextBridge.exposeInMainWorld("music", music);
