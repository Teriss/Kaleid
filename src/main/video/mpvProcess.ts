import { app } from "electron";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { VideoState } from "../../shared/video";
import { videoBinary } from "../videoFiles";
import type { Playback } from "./types";

export function sendMpvCommand(p: Playback, command: unknown[]): Promise<any> {
  return new Promise((resolve, reject) => {
    if (p.closed || !p.socket || p.socket.destroyed) {
      reject(new Error("播放器连接已关闭"));
      return;
    }
    const id = ++p.requestId;
    const timer = setTimeout(() => {
      p.pending.delete(id);
      reject(new Error("播放器响应超时"));
    }, 5000);
    p.pending.set(id, { resolve, reject, timer });
    p.socket.write(
      JSON.stringify({ command, request_id: id }) + "\n",
      (error) => {
        if (error) {
          clearTimeout(timer);
          p.pending.delete(id);
          reject(error);
        }
      },
    );
  });
}

export async function connectMpvSocket(
  p: Playback,
  pipe: string,
  opts: {
    isCurrent: () => boolean;
    onMessage: (event: any) => void;
    onFail: (
      kind: NonNullable<VideoState["error"]>["kind"],
      message: string,
    ) => void;
  },
) {
  const deadline = Date.now() + 10000;
  while (!p.closed && opts.isCurrent() && Date.now() < deadline) {
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const candidate = net.createConnection(pipe);
        const timer = setTimeout(() => {
          candidate.destroy();
          reject(new Error("连接超时"));
        }, 500);
        candidate.once("connect", () => {
          clearTimeout(timer);
          candidate.removeListener("error", failed);
          resolve(candidate);
        });
        const failed = (error: Error) => {
          clearTimeout(timer);
          candidate.destroy();
          reject(error);
        };
        candidate.once("error", failed);
      });
      if (p.closed || !opts.isCurrent()) {
        socket.destroy();
        throw new Error("播放已取消");
      }
      p.socket = socket;
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (part: string) => {
        buffer += part;
        if (buffer.length > 4 * 1024 * 1024) {
          socket.destroy();
          return;
        }
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            opts.onMessage(JSON.parse(line));
          } catch (error) {
            console.warn("mpv event", error);
          }
        }
      });
      socket.on("error", () => opts.onFail("engine", "播放器连接中断，请重试。"));
      socket.on("close", () => {
        if (!p.closed) opts.onFail("engine", "播放器已断开，请重试。");
      });
      return;
    } catch {
      if (p.state.status === "error") throw new Error(p.state.error?.message);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("播放器启动超时");
}

export function spawnVideoHost(
  p: Playback,
  parent: Buffer,
  onUnexpectedExit: () => void,
) {
  return new Promise<number>((resolve, reject) => {
    const hwnd =
      parent.length >= 8
        ? parent.readBigUInt64LE().toString()
        : String(parent.readUInt32LE());
    const child = spawn(videoBinary("host"), [hwnd, String(process.pid)], {
      windowsHide: true,
      stdio: "pipe",
    });
    p.host = child;
    const timer = setTimeout(
      () => reject(new Error("画面宿主启动超时")),
      10000,
    );
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part) => {
      output += part;
      while (output.includes("\n")) {
        const end = output.indexOf("\n");
        const line = output.slice(0, end);
        output = output.slice(end + 1);
        try {
          const value = JSON.parse(line);
          if (value.hwnd) {
            clearTimeout(timer);
            resolve(value.hwnd);
          }
          if (value.moved || value.resized) {
            const id = value.moved ?? value.resized;
            const move = p.hostMoves?.get(id);
            p.hostMoves?.delete(id);
            if (move) {
              clearTimeout(move.timer);
              value.ok
                ? move.resolve()
                : move.reject(new Error("视频窗口迁移失败"));
            }
          }
        } catch {
          clearTimeout(timer);
          reject(new Error("无效的宿主窗口"));
        }
      }
    });
    child.stdin.on("error", () => {});
    child.stderr.on("data", (part) => {
      p.log = (p.log + part.toString()).slice(-8192);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("画面宿主已退出"));
      if (!p.closed) onUnexpectedExit();
    });
  });
}

export async function writeMpvInputConfig(): Promise<string> {
  const configDirectory = path.join(app.getPath("userData"), "video");
  await fs.mkdir(configDirectory, { recursive: true });
  const inputFile = path.join(configDirectory, "input.conf");
  await fs.writeFile(
    inputFile,
    [
      "SPACE script-message kaleid-input toggle-pause",
      "LEFT seek -5",
      "RIGHT seek 5",
      "Shift+LEFT seek -30",
      "Shift+RIGHT seek 30",
      "UP add volume 5",
      "DOWN add volume -5",
      "m cycle mute",
      "f script-message kaleid-input fullscreen",
      "ESC script-message kaleid-input escape",
      "MBTN_BACK script-message kaleid-input back",
      "GO_BACK script-message kaleid-input back",
      "MBTN_LEFT script-message kaleid-input toggle-pause",
      "MBTN_LEFT_DBL script-message kaleid-input fullscreen",
      "MOUSE_MOVE script-message kaleid-input activity",
      "WHEEL_UP add volume 5",
      "WHEEL_DOWN add volume -5",
      "TAB script-message kaleid-input activity tab",
      "Shift+TAB script-message kaleid-input activity backtab",
    ]
      .map((binding) =>
        /^(SPACE|LEFT|RIGHT|Shift\+LEFT|Shift\+RIGHT|UP|DOWN|m|MBTN_LEFT|WHEEL_UP|WHEEL_DOWN) /.test(
          binding,
        )
          ? `${binding}; script-message kaleid-input activity`
          : binding,
      )
      .join("\n"),
  );
  return inputFile;
}

export function createMpvPipePath(): string {
  return [
    "",
    "",
    ".",
    "pipe",
    "kaleid-video-" + process.pid + "-" + randomUUID(),
  ].join(String.fromCharCode(92));
}

export function spawnMpvProcess(
  p: Playback,
  hwnd: number,
  pipe: string,
  inputFile: string,
  onFail: (
    kind: NonNullable<VideoState["error"]>["kind"],
    message: string,
  ) => void,
) {
  p.mpv = spawn(
    videoBinary("mpv"),
    [
      "--no-config",
      "--idle=yes",
      "--keep-open=yes",
      "--osc=no",
      "--osd-level=1",
      "--terminal=no",
      "--input-default-bindings=no",
      `--input-conf=${inputFile}`,
      "--input-vo-keyboard=yes",
      "--input-media-keys=no",
      "--stop-screensaver=no",
      "--window-dragging=no",
      `--wid=${hwnd >>> 0}`,
      `--input-ipc-server=${pipe}`,
      "--hwdec=auto",
      "--sub-auto=no",
      "--autoload-files=no",
      "--access-references=no",
      "--load-scripts=no",
      "--vo=gpu-next",
      "--gpu-api=d3d11",
    ],
    { windowsHide: true, stdio: "pipe" },
  );
  p.mpv.stderr.on("data", (part) => {
    p.log = (p.log + part.toString()).slice(-8192);
  });
  p.mpv.stdout.resume();
  p.mpv.stdin.on("error", () => {});
  p.mpv.once("error", (error) =>
    onFail("engine", `无法启动播放内核：${error.message}`),
  );
  p.mpv.once("exit", () => {
    if (!p.closed) onFail("engine", "播放内核意外退出，请重试。");
  });
}
