import { contextBridge, ipcRenderer } from "electron";
import type { IPC_CHANNELS, IPC_EVENTS } from "../shared/ipc/channels";
import type { MusicWindowBootstrap, MusicWindowState } from "../shared/music";

// Keep channel literals inline so sandboxed preload produces a self-contained
// CJS bundle with no shared chunk require(), while still type-checking names
// against the shared IPC registry.
const CHANNELS = {
  musicWindowBootstrap: "music:window-bootstrap",
  musicWindowSnapshot: "music:window-snapshot",
  musicWindowPin: "music:window-pin",
  musicWindowReady: "music:window-ready",
  musicWindowInteraction: "music:window-interaction",
  musicCommand: "music:command",
  appTheme: "app:theme",
} as const satisfies Partial<typeof IPC_CHANNELS>;

const EVENTS = {
  musicState: "music:state",
  musicWindowPointer: "music:window-pointer",
  appTheme: "app:theme",
} as const satisfies Partial<typeof IPC_EVENTS>;

// Start this IPC while the renderer's JS/CSS is still loading, not in a React effect.
let initial: MusicWindowBootstrap | null = null;
let buffered: Partial<MusicWindowState> = {};
ipcRenderer.on(EVENTS.musicState, (_event, patch: Partial<MusicWindowState>) => {
  if (initial) initial = { ...initial, state: { ...initial.state, ...patch } };
  else buffered = { ...buffered, ...patch };
});
const bootstrap: Promise<MusicWindowBootstrap> = ipcRenderer
  .invoke(CHANNELS.musicWindowBootstrap)
  .then((value: MusicWindowBootstrap) => {
    initial = { ...value, state: { ...value.state, ...buffered } };
    buffered = {};
    return initial;
  });
// The React error boundary can still present a failure without an unhandled rejection.
void bootstrap.catch(() => {});
function listen<T>(channel: string, callback: (value: T) => void) {
  const listener = (_event: unknown, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
contextBridge.exposeInMainWorld("music", {
  windowInitial: () => initial,
  windowBootstrap: () => bootstrap.then(() => initial),
  windowSnapshot: () => ipcRenderer.invoke(CHANNELS.musicWindowSnapshot),
  windowPin: (value?: boolean) =>
    ipcRenderer.invoke(CHANNELS.musicWindowPin, value),
  windowReady: () => ipcRenderer.send(CHANNELS.musicWindowReady),
  windowInteraction: (active: boolean) =>
    ipcRenderer.send(CHANNELS.musicWindowInteraction, active),
  onWindowPointer: (callback: (inside: boolean) => void) =>
    listen(EVENTS.musicWindowPointer, callback),
  onState: (callback: (state: Partial<MusicWindowState>) => void) =>
    listen(EVENTS.musicState, callback),
  command: (command: string, value?: number) =>
    ipcRenderer.send(CHANNELS.musicCommand, command, value),
});
contextBridge.exposeInMainWorld("media", {
  appTheme: () => ipcRenderer.invoke(CHANNELS.appTheme),
  onTheme: (callback: (theme: "dark" | "light") => void) =>
    listen(EVENTS.appTheme, callback),
});
