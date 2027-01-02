import { app, BrowserWindow, screen } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { win32WindowHelper } from "../win32WindowHelper";
import type { Playback, VideoOverlayBridge } from "./types";

export interface FloatingWindowController {
  getFloating(): BrowserWindow | undefined;
  ensureFloatingWindow(
    p: Playback,
    main: BrowserWindow,
    isCurrent: () => boolean,
  ): Promise<BrowserWindow | undefined>;
  closeFloating(): void;
  setPin(p: Playback, value: boolean): void;
  handleWindowGesture(
    p: Playback,
    value: { type: string; x: number; y: number; edge?: string },
  ): { moved: boolean };
  flushWindowSave(): Promise<void>;
}

export function createFloatingWindowController(deps: {
  overlay?: VideoOverlayBridge;
  getCurrent: () => Playback | undefined;
  onWindowChange: (p: Playback) => void;
  onUserClose: () => void;
}): FloatingWindowController {
  let floating: BrowserWindow | undefined;
  let closingFloating = false;
  let windowSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let windowSave = Promise.resolve();
  let gesture:
    | {
        sessionId: string;
        x: number;
        y: number;
        bounds: Electron.Rectangle;
        edge: string;
        moved: boolean;
      }
    | undefined;

  const windowPrefsPath = () =>
    path.join(app.getPath("userData"), "video-window.json");

  function setFloatingBounds(bounds: Electron.Rectangle) {
    if (!floating || floating.isDestroyed()) return;
    // Apply exact PerMonitorV2 physical pixel bounds via Win32 SetWindowPos so
    // fractional Windows scaling never accumulates +1px DIP rounding drift
    // (eliminating the legacy 3x setBounds compensation loop).
    if (win32WindowHelper.setWindowBounds(floating, bounds, true)) {
      return;
    }
    floating.setBounds(bounds);
  }

  async function setFloatingBoundsAsync(bounds: Electron.Rectangle) {
    if (!floating || floating.isDestroyed()) return;
    if (win32WindowHelper.isAvailable()) {
      try {
        const res = await win32WindowHelper.setWindowBoundsAsync(
          floating,
          bounds,
          true,
          500,
        );
        if (res.ok) return;
      } catch {
        // Fall through to single Electron setBounds.
      }
    }
    floating.setBounds(bounds);
  }

  function saveWindow() {
    if (
      !floating ||
      floating.isDestroyed() ||
      floating.isFullScreen() ||
      floating.isMinimized()
    )
      return;
    const value = {
      ...floating.getBounds(),
      alwaysOnTop: floating.isAlwaysOnTop(),
    };
    windowSave = windowSave
      .then(() => fs.writeFile(windowPrefsPath(), JSON.stringify(value)))
      .catch(console.error);
  }

  function closeFloating() {
    gesture = undefined;
    clearTimeout(windowSaveTimer);
    saveWindow();
    closingFloating = true;
    floating?.destroy();
    floating = undefined;
    closingFloating = false;
  }

  async function ensureFloatingWindow(
    p: Playback,
    main: BrowserWindow,
    isCurrent: () => boolean,
  ) {
    if (floating) return floating;
    const saved = await fs
      .readFile(windowPrefsPath(), "utf8")
      .then((value) => JSON.parse(value))
      .catch(() => ({}));
    if (p.closed || !isCurrent()) return undefined;
    const display = screen.getDisplayMatching(main.getBounds()).workArea;
    const requestedWidth = Math.max(
      320,
      Number.isFinite(saved.width) ? saved.width : 480,
    );
    const requestedHeight = Math.max(
      180,
      Number.isFinite(saved.height) ? saved.height : 310,
    );
    const area = screen.getDisplayMatching({
      x: saved.x ?? display.x,
      y: saved.y ?? display.y,
      width: requestedWidth,
      height: requestedHeight,
    }).workArea;
    const width = Math.min(area.width, requestedWidth);
    const height = Math.min(area.height, requestedHeight);
    const x = Math.max(
      area.x,
      Math.min(
        area.x + area.width - width,
        saved.x ?? area.x + area.width - width - 24,
      ),
    );
    const y = Math.max(
      area.y,
      Math.min(
        area.y + area.height - height,
        saved.y ?? area.y + area.height - height - 24,
      ),
    );
    floating = new BrowserWindow({
      x,
      y,
      width,
      height,
      minWidth: 320,
      minHeight: 180,
      frame: false,
      thickFrame: false,
      resizable: true,
      title: `Kaleid 视频 · ${p.item?.title ?? "正在播放"}`,
      backgroundColor: "#000000",
      alwaysOnTop: saved.alwaysOnTop !== false,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    floating.setMenu(null);
    await setFloatingBoundsAsync({ x, y, width, height });
    if (p.closed || !isCurrent() || !floating || floating.isDestroyed()) {
      closeFloating();
      return undefined;
    }
    floating.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    floating.webContents.on("will-navigate", (event) => event.preventDefault());
    const onWindowChange = () => {
      deps.overlay?.refresh();
      const current = deps.getCurrent();
      if (current?.state.presentation === "floating") {
        current.state.fullscreen = floating?.isFullScreen() ?? false;
        deps.onWindowChange(current);
      }
      clearTimeout(windowSaveTimer);
      windowSaveTimer = setTimeout(saveWindow, 250);
    };
    floating.on("move", onWindowChange);
    floating.on("resize", onWindowChange);
    floating.on("restore", onWindowChange);
    floating.on("show", onWindowChange);
    floating.on("hide", onWindowChange);
    floating.on("minimize", onWindowChange);
    floating.on("enter-full-screen", onWindowChange);
    floating.on("leave-full-screen", onWindowChange);
    floating.on("close", (event) => {
      if (closingFloating) return;
      event.preventDefault();
      deps.onUserClose();
    });
    return floating;
  }

  function setPin(p: Playback, value: boolean) {
    floating?.setAlwaysOnTop(value);
    p.state.alwaysOnTop = value;
    if (floating) deps.overlay?.setHostWindow(floating);
    saveWindow();
  }

  function handleWindowGesture(
    p: Playback,
    value: { type: string; x: number; y: number; edge?: string },
  ) {
    if (
      !floating ||
      p.state.presentation !== "floating" ||
      floating.isFullScreen()
    ) {
      gesture = undefined;
      return { moved: false };
    }
    if (value.type === "begin") {
      gesture = {
        sessionId: p.state.sessionId,
        x: value.x,
        y: value.y,
        bounds: floating.getBounds(),
        edge: value.edge ?? "",
        moved: false,
      };
      return { moved: false };
    }
    if (!gesture || gesture.sessionId !== p.state.sessionId)
      return { moved: false };
    const dx = Math.round(value.x - gesture.x);
    const dy = Math.round(value.y - gesture.y);
    if (Math.abs(dx) + Math.abs(dy) > 4) gesture.moved = true;
    if (gesture.moved) {
      const b = gesture.bounds;
      const edge = gesture.edge;
      const next = { ...b };
      if (!edge) {
        next.x += dx;
        next.y += dy;
      }
      if (edge.includes("e")) next.width = Math.max(320, b.width + dx);
      if (edge.includes("s")) next.height = Math.max(180, b.height + dy);
      if (edge.includes("w")) {
        next.width = Math.max(320, b.width - dx);
        next.x = b.x + b.width - next.width;
      }
      if (edge.includes("n")) {
        next.height = Math.max(180, b.height - dy);
        next.y = b.y + b.height - next.height;
      }
      setFloatingBounds(next);
    }
    const moved = gesture.moved;
    if (value.type === "end") {
      gesture = undefined;
      saveWindow();
    }
    return { moved };
  }

  return {
    getFloating: () => floating,
    ensureFloatingWindow,
    closeFloating,
    setPin,
    handleWindowGesture,
    flushWindowSave: () => windowSave,
  };
}
