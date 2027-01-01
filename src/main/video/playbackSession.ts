import { app, BrowserWindow, dialog, powerSaveBlocker, screen } from "electron";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { MediaItem } from "../../shared/types";
import {
  resumeVideo,
  videoPreferences,
  type VideoBounds,
  type VideoCommand,
  type VideoPreferences,
  type VideoState,
} from "../../shared/video";
import { VideoEnhancer } from "../videoEnhancement";
import type { VideoExports } from "../videoExport";
import { videoBinary } from "../videoFiles";
import {
  createFloatingWindowController,
  type FloatingWindowController,
} from "./floatingWindow";
import {
  connectMpvSocket,
  createMpvPipePath,
  sendMpvCommand,
  spawnMpvProcess,
  spawnVideoHost,
  writeMpvInputConfig,
} from "./mpvProcess";
import {
  OBSERVED_MPV_PROPERTIES,
  type Playback,
  type VideoCall,
  type VideoOverlayBridge,
} from "./types";

export interface PlaybackSessionController {
  readonly floatingController: FloatingWindowController;
  getCurrent(): Playback | undefined;
  active(sessionId: unknown): Playback;
  raw(p: Playback, command: unknown[]): Promise<any>;
  send(p: Playback, immediate?: boolean): void;
  openSession(input: any, window: BrowserWindow): VideoState;
  closeSession(sessionId: unknown, window: BrowserWindow): Promise<void>;
  presentSession(
    p: Playback,
    mode: "card" | "embedded" | "floating",
    reason?: "manual" | "automatic",
  ): Promise<void>;
  synchronizeSurface(p: Playback, logical?: VideoBounds): Promise<void>;
  audioFocusAck(ticket: unknown): void;
  musicFocus(): Promise<boolean>;
  applyCommand(
    p: Playback,
    command: VideoCommand,
    window: BrowserWindow,
  ): Promise<void>;
  bindWindow(window: BrowserWindow): void;
}

export function createPlaybackSessionController(deps: {
  getWindow: () => BrowserWindow | null;
  call: VideoCall;
  overlay?: VideoOverlayBridge;
  exports: VideoExports;
}): PlaybackSessionController {
  const { getWindow, call, overlay, exports } = deps;
  let current: Playback | undefined;
  let opening: Promise<unknown> = Promise.resolve();
  let quitting = false;
  let quitPending = false;
  let presenting: Promise<void> = Promise.resolve();
  let audioSerial = 0;
  const audioAcks = new Map<number, () => void>();

  const videoInput = (action: "close" | "restore") => {
    if (current && !current.closed)
      getWindow()?.webContents.send("video:input", {
        sessionId: current.state.sessionId,
        action,
      });
  };

  const floatingController = createFloatingWindowController({
    overlay,
    getCurrent: () => current,
    onWindowChange: (p) => {
      refreshSurface(p);
      send(p, true);
    },
    onUserClose: () => {
      videoInput("close");
      if (current) void cleanup(current);
    },
  });

  const playbackWindow = () => {
    const floating = floatingController.getFloating();
    return floating &&
      !floating.isDestroyed() &&
      current?.state.presentation === "floating"
      ? floating
      : getWindow();
  };

  const publishEdgeInput = (active: boolean) => {
    const p = current;
    if (!p || p.closed || current !== p) return;
    getWindow()?.webContents.send("video:input", {
      sessionId: p.state.sessionId,
      action: active ? "edge-enter" : "edge-leave",
    });
  };
  overlay?.onEdgeActivity(publishEdgeInput);

  const send = (p: Playback, immediate = false) => {
    if (p.closed || current !== p) return;
    const publish = () => {
      p.publishTimer = undefined;
      getWindow()?.webContents.send("video:state", p.state);
    };
    if (immediate) {
      clearTimeout(p.publishTimer);
      publish();
    } else if (!p.publishTimer) p.publishTimer = setTimeout(publish, 100);
  };

  function power(p: Playback) {
    const active = !p.closed && p.state.status === "ready" && !p.state.paused;
    if (active && p.blocker === undefined)
      p.blocker = powerSaveBlocker.start("prevent-display-sleep");
    if (!active && p.blocker !== undefined) {
      if (powerSaveBlocker.isStarted(p.blocker))
        powerSaveBlocker.stop(p.blocker);
      p.blocker = undefined;
    }
  }

  function save(p: Playback) {
    if (
      !p.item ||
      !Number.isFinite(p.state.position) ||
      p.state.status === "loading"
    )
      return p.saveJob;
    const progress = {
      position: p.completed ? 0 : Math.max(0, p.state.position),
      duration: p.state.duration,
      completed: p.completed,
    };
    p.saveJob = p.saveJob
      .catch(() => {})
      .then(() => call("saveProgress", p.state.mediaId, progress));
    return p.saveJob;
  }

  async function synchronizeSurface(p: Playback, logical?: VideoBounds) {
    if (p.closed || current !== p) return;
    const window = playbackWindow();
    if (!window) return;
    const content = window.getContentBounds();
    const scale = screen.getDisplayMatching(content).scaleFactor;
    const input = logical ??
      p.logicalBounds ?? {
        x: 0,
        y: 0,
        width: content.width,
        height: content.height,
        visible: true,
      };
    if (logical) p.logicalBounds = logical;
    const whole = p.state.fullscreen || p.state.presentation === "floating";
    const x = whole ? 0 : Math.max(0, Math.min(content.width, input.x));
    const y = whole ? 0 : Math.max(0, Math.min(content.height, input.y));
    p.bounds = {
      x: Math.round(x * scale),
      y: Math.round(y * scale),
      width: Math.round(
        Math.max(
          0,
          Math.min(whole ? content.width : input.width, content.width - x),
        ) * scale,
      ),
      height: Math.round(
        Math.max(
          0,
          Math.min(whole ? content.height : input.height, content.height - y),
        ) * scale,
      ),
      visible:
        input.visible &&
        (p.state.status === "ready" || p.state.status === "ended") &&
        !p.dialogOpen,
    };
    if (!p.host) return;
    const rectId = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        p.hostMoves?.delete(rectId);
        reject(new Error("画面尺寸同步超时"));
      }, 3000);
      (p.hostMoves ??= new Map()).set(rectId, { resolve, reject, timer });
      p.host!.stdin.write(JSON.stringify({ ...p.bounds, rectId }) + "\n");
    });
    if (p.state.surface) {
      p.state.surface.sizedAt ??= Date.now();
      if (p.bounds.visible) p.state.surface.shownAt ??= Date.now();
    }
  }

  function refreshSurface(p: Playback) {
    overlay?.refresh();
    void synchronizeSurface(p).catch((error) => {
      if (!p.closed) console.warn(error);
    });
    getWindow()?.webContents.send("video:input", {
      sessionId: p.state.sessionId,
      action: "surface-update",
    });
  }

  async function present(p: Playback, mode: "card" | "embedded" | "floating") {
    const main = getWindow();
    if (!main || p.closed || current !== p) return;
    if (mode === "floating") {
      await floatingController.ensureFloatingWindow(
        p,
        main,
        () => current === p,
      );
    }
    if (p.closed || current !== p) return;
    const target =
      mode === "floating" ? floatingController.getFloating()! : main;
    if (p.state.presentation !== mode) {
      const previousMode = p.state.presentation;
      if (p.state.presentation && playbackWindow()?.isFullScreen())
        playbackWindow()?.setFullScreen(false);
      p.state.presentation = mode;
      p.state.fullscreen = target.isFullScreen();
      const handle = target.getNativeWindowHandle();
      const parent =
        handle.length >= 8
          ? handle.readBigUInt64LE().toString()
          : String(handle.readUInt32LE());
      if (p.host && (previousMode === "floating" || mode === "floating"))
        await new Promise<void>((resolve, reject) => {
          const moveId = randomUUID();
          const timer = setTimeout(() => {
            p.hostMoves?.delete(moveId);
            reject(new Error("视频窗口迁移超时"));
          }, 3000);
          (p.hostMoves ??= new Map()).set(moveId, { resolve, reject, timer });
          p.host!.stdin.write(JSON.stringify({ parent, moveId }) + "\n");
        });
    }
    if (p.closed || current !== p) return;
    overlay?.setHostWindow(target);
    await synchronizeSurface(p);
    if (mode === "floating") {
      p.state.alwaysOnTop = target.isAlwaysOnTop();
      target.showInactive();
    } else {
      if (main.isMinimized()) main.restore();
      main.show();
      floatingController.closeFloating();
    }
    send(p, true);
  }

  async function grantVideo(p: Playback, ticket: number) {
    if (p.closed || current !== p || ticket !== audioSerial) return false;
    const acknowledged = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        audioAcks.delete(ticket);
        resolve(false);
      }, 2000);
      audioAcks.set(ticket, () => {
        clearTimeout(timer);
        audioAcks.delete(ticket);
        resolve(true);
      });
      getWindow()?.webContents.send("video:audio-focus", ticket);
    });
    return acknowledged && !p.closed && current === p && ticket === audioSerial;
  }

  async function pauseVideo(p: Playback, paused: boolean) {
    if (!paused) {
      const ticket = ++audioSerial;
      p.audioTicket = ticket;
      if (!(await grantVideo(p, ticket))) return;
      if (p.completed) {
        p.completed = false;
        p.state.status = "ready";
        await sendMpvCommand(p, ["seek", 0, "absolute+exact"]);
      }
    } else {
      ++audioSerial;
      p.audioTicket = undefined;
    }
    if (p.closed || current !== p) return;
    await sendMpvCommand(p, ["set_property", "pause", paused]);
    p.state.paused = paused;
    power(p);
    send(p, true);
  }

  function cleanup(p: Playback): Promise<void> {
    if (p.cleanupJob) return p.cleanupJob;
    p.cleanupJob = (async () => {
      clearInterval(p.timer);
      clearTimeout(p.publishTimer);
      p.closed = true;
      p.enhancer?.close();
      power(p);
      await save(p).catch(console.error);
      if (p.preferencesLoaded)
        await call("saveVideoPreferences", p.state.preferences).catch(
          console.error,
        );
      p.socket?.destroy();
      for (const job of p.pending.values()) {
        clearTimeout(job.timer);
        job.reject(new Error("播放会话已结束"));
      }
      p.pending.clear();
      for (const move of p.hostMoves?.values() ?? []) {
        clearTimeout(move.timer);
        move.reject(new Error("播放会话已结束"));
      }
      p.hostMoves?.clear();
      p.mpv?.kill();
      p.host?.stdin.end();
      p.host?.kill();
      if (current === p) current = undefined;
      if (!current) {
        const main = getWindow();
        if (main) overlay?.setHostWindow(main);
        floatingController.closeFloating();
      }
    })();
    return p.cleanupJob;
  }

  function fail(
    p: Playback,
    kind: NonNullable<VideoState["error"]>["kind"],
    message: string,
  ) {
    if (p.closed || current !== p || p.state.status === "error") return;
    p.state.status = "error";
    p.state.paused = true;
    p.state.error = { kind, message };
    p.enhancer?.close();
    power(p);
    if (p.bounds)
      p.host?.stdin.write(
        JSON.stringify({ ...p.bounds, visible: false }) + "\n",
      );
    send(p, true);
    void save(p).catch(console.error);
    console.warn("Video playback failed", kind, p.log.slice(-2000));
    clearInterval(p.timer);
    p.socket?.destroy();
    p.mpv?.kill();
    p.host?.kill();
  }

  async function setPreferences(p: Playback, value: Partial<VideoPreferences>) {
    const next = videoPreferences({ ...p.state.preferences, ...value });
    const previous = p.state.preferences;
    p.state.preferences = next;
    const properties: [keyof VideoPreferences, string, unknown][] = [
      ["volume", "volume", next.volume],
      ["muted", "mute", next.muted],
      ["speed", "speed", next.speed],
      ["hardwareDecoding", "hwdec", next.hardwareDecoding ? "auto" : "no"],
      ["subtitles", "sub-visibility", next.subtitles],
      ["subtitleSize", "sub-font-size", next.subtitleSize],
      ["subtitlePosition", "sub-pos", next.subtitlePosition],
      ["subtitleDelay", "sub-delay", next.subtitleDelay],
      ["audioDelay", "audio-delay", next.audioDelay],
      ["fit", "panscan", next.fit === "cover" ? 1 : 0],
      ["fit", "video-unscaled", next.fit === "original" ? "yes" : "no"],
      [
        "aspect",
        "video-aspect-override",
        next.aspect === "auto" ? "-1" : next.aspect,
      ],
      ["rotation", "video-rotate", next.rotation],
    ].filter(([field]) => Object.hasOwn(value, String(field))) as [
      keyof VideoPreferences,
      string,
      unknown,
    ][];
    if (p.socket && !p.socket.destroyed && !p.closed) {
      const commands = properties.map(([, key, propValue]) =>
        sendMpvCommand(p, ["set_property", key, propValue]),
      );
      const results = await Promise.allSettled(commands);
      results.forEach((result, index) => {
        if (result.status === "rejected")
          console.warn("mpv property", properties[index][1], result.reason);
      });
    }
    await call("saveVideoPreferences", next);
    void p.enhancer?.update();
    if (previous.hardwareDecoding !== next.hardwareDecoding)
      void save(p).catch(console.error);
    send(p, true);
  }

  function handleMessage(p: Playback, event: any) {
    if (p.closed || current !== p) return;
    if (typeof event.request_id === "number") {
      const job = p.pending.get(event.request_id);
      if (job) {
        clearTimeout(job.timer);
        p.pending.delete(event.request_id);
        if (event.error === "success") job.resolve(event.data);
        else job.reject(new Error(String(event.error)));
      }
    }
    if (event.event === "property-change") {
      const data = event.data;
      switch (event.name) {
        case "eof-reached":
          if (data === true && p.state.status === "ready") {
            p.completed = true;
            p.state.status = "ended";
            p.state.paused = true;
            power(p);
            void save(p).catch(console.error);
            send(p, true);
          } else if (data === false && p.state.status === "ended") {
            p.completed = false;
            p.state.status = "ready";
            power(p);
          }
          break;
        case "time-pos":
          if (Number.isFinite(data)) p.state.position = Math.max(0, data);
          break;
        case "duration":
          if (Number.isFinite(data)) p.state.duration = Math.max(0, data);
          break;
        case "pause":
          p.state.paused = Boolean(data);
          power(p);
          if (data) void save(p).catch(console.error);
          break;
        case "track-list":
          p.state.tracks = Array.isArray(data)
            ? data.filter((t: any) => t.type === "audio" || t.type === "sub")
            : [];
          break;
        case "volume":
          if (Number.isFinite(data)) p.state.preferences.volume = data;
          break;
        case "mute":
          p.state.preferences.muted = Boolean(data);
          break;
        case "speed":
          if (Number.isFinite(data)) p.state.preferences.speed = data;
          break;
      }
      send(p);
    }
    if (event.event === "seek") p.enhancer?.reset();
    if (event.event === "log-message")
      p.enhancer?.log(String(event.text ?? ""));
    if (event.event === "playback-restart") void save(p).catch(console.error);
    if (event.event === "end-file") {
      if (event.reason === "eof") {
        p.completed = true;
        p.state.status = "ended";
        p.state.paused = true;
        power(p);
        void save(p).catch(console.error);
        send(p, true);
      } else if (event.reason === "error")
        fail(
          p,
          /invalid|unrecognized|format/i.test(event.file_error ?? "")
            ? "damaged"
            : "decode",
          "视频解码失败，可尝试关闭硬件解码后重试。",
        );
    }
    if (
      event.event === "client-message" &&
      event.args?.[0] === "kaleid-input"
    ) {
      const action = event.args[1];
      if (action === "toggle-pause") {
        void pauseVideo(p, !p.state.paused).catch(console.error);
        return;
      }
      if (action === "activity" && ["tab", "backtab"].includes(event.args[2])) {
        const contents = getWindow()?.webContents;
        const modifiers: "shift"[] =
          event.args[2] === "backtab" ? ["shift"] : [];
        if (!overlay?.focusControls(event.args[2] === "backtab")) {
          contents?.focus();
          contents?.sendInputEvent({
            type: "keyDown",
            keyCode: "Tab",
            modifiers,
          });
          contents?.sendInputEvent({
            type: "keyUp",
            keyCode: "Tab",
            modifiers,
          });
        }
      }
      if (["fullscreen", "escape", "activity", "back"].includes(action))
        getWindow()?.webContents.send("video:input", {
          sessionId: p.state.sessionId,
          action,
        });
    }
  }

  async function start(
    p: Playback,
    input: { autoPlay: boolean; fromStart?: boolean },
  ) {
    try {
      let source: { item: MediaItem; path: string };
      try {
        source = await call("videoFile", p.state.mediaId);
      } catch {
        fail(p, "offline", "视频文件不可用，请检查来源目录或重新扫描。");
        return;
      }
      if (p.closed || current !== p) return;
      p.item = source.item;
      p.state.preferences = videoPreferences(await call("videoPreferences"));
      p.preferencesLoaded = true;
      if (p.closed || current !== p) return;
      p.state.duration = source.item.duration ?? 0;
      const startPosition = input.fromStart
        ? 0
        : resumeVideo(
            source.item.progress?.position,
            p.state.duration,
            source.item.progress?.completed,
          );
      p.state.position = startPosition;
      p.state.resumed = startPosition > 0;
      await Promise.all([
        fs.access(videoBinary("host")),
        fs.access(videoBinary("mpv")),
      ]);
      if (p.closed || current !== p) return;
      const window = getWindow();
      if (!window) throw new Error("窗口已关闭");
      const hwnd = await spawnVideoHost(
        p,
        (playbackWindow() ?? window).getNativeWindowHandle(),
        () => fail(p, "engine", "视频画面宿主意外退出，请重试。"),
      );
      if (p.state.surface) p.state.surface.hostReadyAt = Date.now();
      if (p.closed || current !== p) return;
      await synchronizeSurface(p);
      const pipe = createMpvPipePath();
      const inputFile = await writeMpvInputConfig();
      if (p.closed || current !== p) return;
      spawnMpvProcess(p, hwnd, pipe, inputFile, (kind, message) =>
        fail(p, kind, message),
      );
      await connectMpvSocket(p, pipe, {
        isCurrent: () => current === p,
        onMessage: (event) => handleMessage(p, event),
        onFail: (kind, message) => fail(p, kind, message),
      });
      await sendMpvCommand(p, ["request_log_messages", "warn"]);
      for (let index = 0; index < OBSERVED_MPV_PROPERTIES.length; index++)
        await sendMpvCommand(p, [
          "observe_property",
          index,
          OBSERVED_MPV_PROPERTIES[index],
        ]);
      await setPreferences(p, p.state.preferences);
      await sendMpvCommand(p, ["set_property", "pause", true]);
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          clearInterval(poll);
          reject(new Error("读取视频超时"));
        }, 20000);
        const poll = setInterval(() => {
          if (p.closed || p.state.status === "error") {
            clearInterval(poll);
            clearTimeout(timer);
            reject(new Error("视频无法加载"));
            return;
          }
          void sendMpvCommand(p, ["get_property", "video-format"])
            .then((format) => {
              if (format) {
                clearInterval(poll);
                clearTimeout(timer);
                resolve();
              }
            })
            .catch(() => {});
        }, 100);
      });
      void loaded.catch(() => {});
      await sendMpvCommand(p, ["loadfile", source.path, "replace"]);
      await loaded;
      if (p.closed || current !== p) return;
      const duration = await sendMpvCommand(p, [
        "get_property",
        "duration",
      ]).catch(() => p.state.duration);
      if (Number.isFinite(duration)) p.state.duration = duration;
      p.state.position = resumeVideo(startPosition, p.state.duration);
      if (p.state.position > 0)
        await sendMpvCommand(p, ["seek", p.state.position, "absolute+exact"]);
      const subtitles = await call("videoSubtitles", p.state.mediaId).catch(
        () => [],
      );
      if (p.closed || current !== p) return;
      for (let index = 0; index < subtitles.length; index++)
        await sendMpvCommand(p, [
          "sub-add",
          subtitles[index],
          index === 0 ? "select" : "auto",
        ]).catch(console.warn);
      p.state.status = "ready";
      await synchronizeSurface(p);
      const gpu = (await app.getGPUInfo("complete").catch(() => ({}))) as any;
      if (p.closed || current !== p) return;
      const devices: any[] = gpu.gpuDevice ?? [];
      const nvidia = devices.some(
        (device) =>
          device.active &&
          device.vendorId === 0x10de &&
          /RTX/i.test(
            device.deviceString ?? device.deviceName ?? JSON.stringify(gpu),
          ),
      );
      p.enhancer = new VideoEnhancer(
        p.state,
        () => p.bounds,
        (commands) => sendMpvCommand(p, commands),
        () => send(p, true),
        nvidia,
      );
      void p.enhancer.update();
      const shouldPlay =
        input.autoPlay &&
        p.audioTicket !== undefined &&
        (await grantVideo(p, p.audioTicket));
      if (p.closed || current !== p) return;
      p.state.paused = !shouldPlay;
      send(p, true);
      await sendMpvCommand(p, ["set_property", "pause", !shouldPlay]);
      if (p.state.surface) p.state.surface.playbackAt = Date.now();
      power(p);
      p.timer = setInterval(() => {
        void save(p).catch(console.error);
        void call("saveVideoPreferences", p.state.preferences).catch(
          console.error,
        );
      }, 5000);
      send(p, true);
    } catch (error) {
      fail(
        p,
        p.socket ? "decode" : "engine",
        p.socket
          ? "无法读取视频，请检查文件是否损坏，或关闭硬件解码后重试。"
          : `无法启动视频播放器，请重新安装播放组件。${String(error).slice(0, 200)}`,
      );
    }
  }

  function active(sessionId: unknown) {
    if (!current || current.closed || current.state.sessionId !== sessionId)
      throw new Error("播放会话已失效");
    return current;
  }

  function openSession(input: any, window: BrowserWindow) {
    const previous = current;
    const p: Playback = {
      state: {
        sessionId: input.sessionId,
        mediaId: input.mediaId,
        status: "loading",
        paused: true,
        position: 0,
        duration: 0,
        tracks: [],
        preferences: videoPreferences(),
        fullscreen: window.isFullScreen(),
        presentation: input.presentation ?? "embedded",
        surface: { startedAt: Date.now() },
        resumed: false,
      },
      pending: new Map(),
      requestId: 0,
      closed: false,
      log: "",
      completed: false,
      saveJob: Promise.resolve(),
      ...(input.presentation === "card"
        ? {
            logicalBounds: {
              x: 0,
              y: 0,
              width: 1,
              height: 1,
              visible: false,
            },
          }
        : {}),
    };
    current = p;
    if (input.autoPlay) p.audioTicket = ++audioSerial;
    overlay?.onEdgeActivity(publishEdgeInput);
    const stopping = previous ? cleanup(previous) : Promise.resolve();
    opening = opening
      .catch(() => {})
      .then(async () => {
        await stopping;
        if (current !== p || p.closed || quitting) return;
        await start(p, input);
      });
    void opening.catch((error) => fail(p, "engine", String(error)));
    return p.state;
  }

  async function closeSession(sessionId: unknown, window: BrowserWindow) {
    if (current && current.state.sessionId === sessionId) {
      const p = current;
      await cleanup(p);
      if (window.isFullScreen()) window.setFullScreen(false);
    }
  }

  async function presentSession(
    p: Playback,
    mode: "card" | "embedded" | "floating",
    reason?: "manual" | "automatic",
  ) {
    p.state.presentationReason =
      mode === "floating" ? (reason ?? "manual") : undefined;
    presenting = presenting.catch(() => {}).then(() => present(p, mode));
    await presenting;
  }

  async function musicFocus() {
    const ticket = ++audioSerial;
    const p = current;
    if (p && !p.closed) {
      p.audioTicket = undefined;
      p.state.paused = true;
      if (p.socket && p.state.status === "ready")
        await sendMpvCommand(p, ["set_property", "pause", true]);
      power(p);
      send(p, true);
    }
    return ticket === audioSerial;
  }

  async function applyCommand(
    p: Playback,
    command: VideoCommand,
    window: BrowserWindow,
  ) {
    if (!command || typeof command !== "object")
      throw new Error("无效的播放操作");
    switch (command.type) {
      case "preview": {
        const range = command.value;
        if (
          range &&
          (![range.start, range.end].every(
            (n) => typeof n === "number" && Number.isFinite(n),
          ) ||
            range.start < 0 ||
            range.end <= range.start ||
            range.end > p.state.duration)
        )
          throw new Error("无效预览范围");
        await sendMpvCommand(p, ["set_property", "ab-loop-a", "no"]);
        await sendMpvCommand(p, ["set_property", "ab-loop-b", "no"]);
        if (range) {
          p.completed = false;
          p.state.status = "ready";
          await sendMpvCommand(p, ["set_property", "ab-loop-a", range.start]);
          await sendMpvCommand(p, ["set_property", "ab-loop-b", range.end]);
          await sendMpvCommand(p, ["seek", range.start, "absolute+exact"]);
        }
        await pauseVideo(p, !range);
        break;
      }
      case "pause":
        if (typeof command.value !== "boolean") throw new Error("无效暂停状态");
        await pauseVideo(p, command.value);
        break;
      case "seek":
        if (
          typeof command.value !== "number" ||
          !Number.isFinite(command.value)
        )
          throw new Error("无效跳转位置");
        p.completed = false;
        p.state.status = "ready";
        await sendMpvCommand(p, [
          "seek",
          command.relative
            ? command.value
            : Math.max(
                0,
                Math.min(command.value, p.state.duration || command.value),
              ),
          command.relative ? "relative+exact" : "absolute+exact",
        ]);
        p.state.position = await sendMpvCommand(p, [
          "get_property",
          "time-pos",
        ]);
        await save(p);
        break;
      case "preferences":
        if (
          !command.value ||
          typeof command.value !== "object" ||
          Array.isArray(command.value)
        )
          throw new Error("无效播放设置");
        await setPreferences(p, command.value);
        break;
      case "track":
        if (
          !["audio", "sub"].includes(command.kind) ||
          (command.id !== "no" &&
            !p.state.tracks.some(
              (track) => track.type === command.kind && track.id === command.id,
            ))
        )
          throw new Error("无效轨道");
        await sendMpvCommand(p, [
          "set_property",
          command.kind === "audio" ? "aid" : "sid",
          command.id,
        ]);
        break;
      case "fullscreen":
        if (typeof command.value !== "boolean") throw new Error("无效全屏状态");
        (playbackWindow() ?? window).setFullScreen(command.value);
        p.state.fullscreen = command.value;
        refreshSurface(p);
        break;
      default:
        throw new Error("不支持的播放操作");
    }
    send(p, true);
  }

  async function requestQuit() {
    if (quitPending || quitting) return;
    quitPending = true;
    try {
      if (exports.hasActive()) {
        const options = {
          type: "question" as const,
          title: "视频正在导出",
          message: "还有尚未完成的导出任务",
          detail: "继续等待会保留应用和任务；退出会取消全部未完成的任务。",
          buttons: ["继续等待", "取消任务并退出"],
          defaultId: 0,
          cancelId: 0,
        };
        const window = getWindow();
        const result = window
          ? await dialog.showMessageBox(window, options)
          : await dialog.showMessageBox(options);
        if (result.response !== 1) return;
      }
      quitting = true;
      await exports.stop();
      if (current) await cleanup(current);
      await floatingController.flushWindowSave();
      app.quit();
    } finally {
      quitPending = false;
    }
  }

  app.on("before-quit", (event) => {
    if (quitting) return;
    if (!current && !exports.hasActive()) return;
    event.preventDefault();
    void requestQuit().catch(console.error);
  });

  function bindWindow(window: BrowserWindow) {
    window.on("enter-full-screen", () => {
      if (current && current.state.presentation !== "floating") {
        current.state.fullscreen = true;
        refreshSurface(current);
        send(current, true);
      }
    });
    window.on("leave-full-screen", () => {
      if (current && current.state.presentation !== "floating") {
        current.state.fullscreen = false;
        refreshSurface(current);
        send(current, true);
      }
    });
    window.on("close", (event) => {
      if (exports.hasActive() && !quitting) {
        event.preventDefault();
        void requestQuit();
        return;
      }
      if (!event.defaultPrevented && current) void cleanup(current);
    });
    window.webContents.on("render-process-gone", () => {
      if (current) void cleanup(current);
    });
    window.webContents.on(
      "did-start-navigation",
      (_event, _url, _inPlace, mainFrame) => {
        if (mainFrame && current) void cleanup(current);
      },
    );
  }

  return {
    floatingController,
    getCurrent: () => current,
    active,
    raw: sendMpvCommand,
    send,
    openSession,
    closeSession,
    presentSession,
    synchronizeSurface,
    audioFocusAck: (ticket) => {
      if (typeof ticket === "number") audioAcks.get(ticket)?.();
    },
    musicFocus,
    applyCommand,
    bindWindow,
  };
}
