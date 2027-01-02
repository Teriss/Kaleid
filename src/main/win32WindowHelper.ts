import { app, type BrowserWindow, screen } from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { videoBinary } from "./videoFiles";

export interface HitRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayWatchOptions {
  overlay: BrowserWindow;
  parent: BrowserWindow;
  visible: boolean;
  suspended: boolean;
  edgeSize?: number;
  regions: HitRegion[];
}

export interface OverlayHitResult {
  ignore: boolean;
  edgeActive: boolean;
}

export interface MiniWindowHitResult {
  inside: boolean;
  ignore: boolean;
}

export interface BoundsResult {
  ok: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function windowHwndString(win: BrowserWindow): string {
  const handle = win.getNativeWindowHandle();
  return handle.length >= 8
    ? handle.readBigUInt64LE().toString()
    : String(handle.readUInt32LE());
}

type OverlayListener = (result: OverlayHitResult) => void;
type MiniListener = (result: MiniWindowHitResult) => void;

class Win32WindowHelper {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private quitting = false;
  private restartCount = 0;
  private quitHookInstalled = false;
  private overlayWatches = new Map<
    string,
    { payload: Record<string, unknown>; onHit: OverlayListener }
  >();
  private miniWatches = new Map<
    string,
    { payload: Record<string, unknown>; onHit: MiniListener }
  >();
  private pendingBounds = new Map<
    string,
    {
      resolve(res: BoundsResult): void;
      reject(err: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  isAvailable(): boolean {
    if (process.platform !== "win32" || this.quitting) return false;
    try {
      return fs.existsSync(videoBinary("host"));
    } catch {
      return false;
    }
  }

  private ensureRunning(): boolean {
    if (!this.isAvailable()) return false;
    if (this.child && !this.child.killed && !this.child.stdin.destroyed) {
      return true;
    }
    if (!this.quitHookInstalled) {
      this.quitHookInstalled = true;
      app.once("will-quit", () => this.dispose());
    }
    try {
      const child = spawn(videoBinary("host"), ["--helper", String(process.pid)], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      this.buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.once("error", () => this.handleExit(child));
      child.once("exit", () => this.handleExit(child));
      return true;
    } catch {
      return false;
    }
  }

  private handleStdout(chunk: string) {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.ready === true) {
        this.restartCount = 0;
        continue;
      }
      if (typeof msg.hitTest === "string") {
        const ov = this.overlayWatches.get(msg.hitTest);
        if (ov && typeof msg.edgeActive === "boolean") {
          ov.onHit({
            ignore: Boolean(msg.ignore),
            edgeActive: Boolean(msg.edgeActive),
          });
          continue;
        }
        const mini = this.miniWatches.get(msg.hitTest);
        if (mini && typeof msg.inside === "boolean") {
          mini.onHit({
            inside: Boolean(msg.inside),
            ignore: Boolean(msg.ignore),
          });
          continue;
        }
      }
      if (typeof msg.boundsSet === "string") {
        const pending = this.pendingBounds.get(msg.boundsSet);
        if (pending) {
          this.pendingBounds.delete(msg.boundsSet);
          clearTimeout(pending.timer);
          pending.resolve({
            ok: Boolean(msg.ok),
            x: Number(msg.x ?? 0),
            y: Number(msg.y ?? 0),
            width: Number(msg.width ?? 0),
            height: Number(msg.height ?? 0),
          });
        }
      }
    }
  }

  private handleExit(exited: ChildProcessWithoutNullStreams) {
    if (this.child === exited) {
      this.child = null;
    }
    for (const [id, pending] of this.pendingBounds) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Win32 helper exited"));
      this.pendingBounds.delete(id);
    }
    if (
      !this.quitting &&
      (this.overlayWatches.size > 0 || this.miniWatches.size > 0) &&
      this.restartCount < 3
    ) {
      this.restartCount++;
      if (this.ensureRunning()) {
        for (const entry of this.overlayWatches.values()) {
          this.send(entry.payload);
        }
        for (const entry of this.miniWatches.values()) {
          this.send(entry.payload);
        }
      }
    }
  }

  private send(payload: Record<string, unknown>): boolean {
    if (!this.ensureRunning() || !this.child || this.child.stdin.destroyed) {
      return false;
    }
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  watchOverlay(
    id: string,
    options: OverlayWatchOptions,
    onHit: OverlayListener,
  ): boolean {
    if (options.overlay.isDestroyed() || options.parent.isDestroyed()) {
      return false;
    }
    const payload = {
      op: "watchOverlay",
      id,
      overlayHwnd: windowHwndString(options.overlay),
      parentHwnd: windowHwndString(options.parent),
      visible: options.visible,
      suspended: options.suspended,
      edgeSize: options.edgeSize ?? 24,
      regions: options.regions,
    };
    this.overlayWatches.set(id, { payload, onHit });
    return this.send(payload);
  }

  watchMiniWindow(
    id: string,
    win: BrowserWindow,
    interacting: boolean,
    onHit: MiniListener,
  ): boolean {
    if (win.isDestroyed()) return false;
    const payload = {
      op: "watchMiniWindow",
      id,
      hwnd: windowHwndString(win),
      interacting,
    };
    this.miniWatches.set(id, { payload, onHit });
    return this.send(payload);
  }

  unwatch(id: string) {
    const had =
      this.overlayWatches.delete(id) || this.miniWatches.delete(id);
    if (had && this.child && !this.child.stdin.destroyed) {
      try {
        this.child.stdin.write(JSON.stringify({ op: "unwatch", id }) + "\n");
      } catch {}
    }
  }

  setWindowBounds(
    win: BrowserWindow,
    bounds: Electron.Rectangle,
    isDip = true,
  ): boolean {
    if (win.isDestroyed() || !this.isAvailable()) return false;
    const rect = isDip ? screen.dipToScreenRect(win, bounds) : bounds;
    return this.send({
      op: "setWindowBounds",
      hwnd: windowHwndString(win),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
      physical: true,
    });
  }

  setWindowBoundsAsync(
    win: BrowserWindow,
    bounds: Electron.Rectangle,
    isDip = true,
    timeoutMs = 500,
  ): Promise<BoundsResult> {
    if (win.isDestroyed() || !this.isAvailable()) {
      return Promise.reject(new Error("Win32 helper unavailable"));
    }
    const rect = isDip ? screen.dipToScreenRect(win, bounds) : bounds;
    const reqId = randomUUID();
    return new Promise<BoundsResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBounds.delete(reqId);
        reject(new Error("Win32 setWindowBounds timed out"));
      }, timeoutMs);
      this.pendingBounds.set(reqId, { resolve, reject, timer });
      const ok = this.send({
        op: "setWindowBounds",
        hwnd: windowHwndString(win),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        physical: true,
        reqId,
      });
      if (!ok) {
        clearTimeout(timer);
        this.pendingBounds.delete(reqId);
        reject(new Error("Win32 helper send failed"));
      }
    });
  }

  dispose() {
    this.quitting = true;
    this.overlayWatches.clear();
    this.miniWatches.clear();
    for (const [id, pending] of this.pendingBounds) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Win32 helper disposed"));
      this.pendingBounds.delete(id);
    }
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        if (!child.stdin.destroyed) {
          child.stdin.end(JSON.stringify({ op: "exit" }) + "\n");
        }
      } catch {}
      try {
        if (!child.killed) child.kill();
      } catch {}
    }
  }
}

export const win32WindowHelper = new Win32WindowHelper();
